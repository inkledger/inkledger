// The code an agent reads, end to end: its key's request, the server, a real runner's app on a real
// port, real git over file://. On PGlite.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { fetch as realFetch } from "undici";
import type { CodeReply, CodeSources } from "@contracts/code";
import { t } from "@contracts/i18n";
import type { CodeTools } from "../code/runner/app";
import { gitIn, HOST_KEY } from "../code/runner/gitSim";

process.env.DATABASE_URL = ":memory:";
const base = mkdtempSync(join(tmpdir(), "ikl-agent-code-"));
const closing: (() => void)[] = [];
afterAll(() => {
  for (const close of closing) close();
  rmSync(base, { recursive: true, force: true });
});
// The network is off in tests (test-setup.ts): this file's own servers alone are reached.
vi.stubGlobal("fetch", (url: string, init?: Parameters<typeof realFetch>[1]) => (url.startsWith("http://127.0.0.1:") ? realFetch(url, init) : Promise.reject(new Error("only this test's servers"))));
vi.spyOn(console, "warn").mockImplementation(() => undefined);

const { getDb, q, resetDbForTests } = await import("../queries/connection");
const app = (await import("../boot")).default;
const { newAgentKey, agentKeyHash } = await import("./keys");
const { useRunnerForTests, runnerClientFor } = await import("../code/runner/client");
const { createRunnerApp } = await import("../code/runner/app");
const { createCodeTools } = await import("../code/runner/codeTools");
const { createGit } = await import("../code/runner/git");
const { createLibrary } = await import("../code/runner/library");
const { rulesOf } = await import("../code/deny");

const TOKEN = "t".repeat(40);
const GB = 1024 ** 3;
const key = newAgentKey();
const stranger = newAgentKey();
let common = "";
let web = "";
/** What the tools do with a reading: the real ones, unless a test holds it. */
let held: CodeTools["run"] | null = null;
let realRun: CodeTools["run"];

const listening = (fetch: (r: Request) => Response | Promise<Response>): Promise<string> =>
  new Promise((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (i: AddressInfo) => resolve(`http://127.0.0.1:${i.port}`));
    closing.push(() => server.close());
  });

function host(name: string, files: Record<string, string | Buffer>, submodule?: string): string {
  const dir = join(base, name);
  mkdirSync(dir);
  const sh = (...args: string[]) => gitIn(dir, args);
  sh("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  sh("add", "-A");
  if (submodule) sh("update-index", "--add", "--cacheinfo", `160000,${submodule},common`);
  sh("commit", "-q", "-m", `first of ${name}`);
  return sh("rev-parse", "HEAD");
}

const HOLDS = { pins: {}, seen: {}, local: [] };
async function post<T = CodeReply>(path: string, body: unknown, k = key): Promise<{ status: number; body: T }> {
  const res = await app.request(`/api/agent/v1/code/${path}`, { method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as T };
}
async function done(tool: string, args: unknown, over: object = {}): Promise<Extract<CodeReply, { status: "done" }>> {
  const { body } = await post("read", { ...HOLDS, tool, args, ...over });
  if (body.status !== "done") throw new Error(JSON.stringify(body));
  return body;
}

beforeAll(async () => {
  await resetDbForTests();
  const person = async (name: string, k: string) => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES (?, ?, 1) RETURNING id", name, name);
    await q("INSERT INTO agent_keys (user_id, key_hash, label, created_at) VALUES (?, ?, 'l', 1)", id, agentKeyHash(k));
    return id;
  };
  const reader = await person("reader", key);
  await person("stranger", stranger);
  common = host("common", { "src/util.ts": "export const util = 1;\n" });
  web = host("web", { "src/latin.txt": Buffer.from("attivit\xe0\n", "latin1"), "src/app.ts": "export const app = 1;\n", ".env": "TOKEN=SECRET_ENV\n", ".gitmodules": '[submodule "common"]\n\tpath = common\n\turl = ../common.git\n' }, common);

  const { parseSshAddress } = await import("../code/repos/sshAddress");
  const { generateDeployKey } = await import("../code/repos/sshKey");
  const store = await import("../code/repos/store");
  const root = join(base, "root");
  const git = createGit({ root, protocol: "file" });
  const repos: { id: number; url: string; sourceVersion: number; deny: string[]; dir: string }[] = [];
  for (const name of ["web", "common"]) {
    const row = await store.createRepo({ name, address: parseSshAddress(`ssh://git@10.0.0.7:22/acme/${name}.git`), branch: "main", key: generateDeployKey("k"), createdBy: reader });
    await q("UPDATE ai_repositories SET readers_url = url, deny_globs = '[]' WHERE id = ?", row.id);
    const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", `readers of ${name}`);
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, reader);
    await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", row.id, team);
    const saved = await store.repoById(row.id);
    if (!saved) throw new Error("no repository");
    repos.push({ id: saved.id, url: saved.url, sourceVersion: saved.sourceVersion, deny: [...(rulesOf(saved) ?? [])], dir: join(base, name) });
  }
  // The host is a folder here; to the server it is the address it has.
  const at = (url: string) => "file://" + (repos.find((r) => r.url === url)?.dir ?? "");
  const library = createLibrary({ root, git: { ...git, tip: (r, ...rest) => git.tip({ ...r, url: at(r.url) }, ...rest), fetchHistory: (r, ...rest) => git.fetchHistory({ ...r, url: at(r.url) }, ...rest) }, maxBytes: 20 * GB, freeBytes: async () => 100 * GB });
  const sync = repos.map((r) => ({ id: r.id, url: r.url, sourceVersion: r.sourceVersion, host: "10.0.0.7", ip: "10.0.0.7", port: 22, hostKey: HOST_KEY, privateKey: "unused over file://", branch: "main", deny: r.deny, print: "p" }));
  await library.sync({ keep: sync.map((r) => ({ id: r.id, url: r.url, sourceVersion: r.sourceVersion })), repos: sync, now: sync.map((r) => r.id) });
  await library.settled();
  const tools = createCodeTools();
  realRun = (place, call, signal) => tools.run(place, call, signal);
  const runner = createRunnerApp({ token: TOKEN, git, library, tools: { ...tools, run: (place, call, signal) => (held ?? tools.run)(place, call, signal) } });
  useRunnerForTests(runnerClientFor({ url: await listening(runner.app.fetch), token: TOKEN }));
  closing.push(() => useRunnerForTests(undefined));
}, 60_000);

// Real processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the code an agent reads", { timeout: 60_000 }, () => {
  it("which repositories, and why none", async () => {
    const sources = async (k: string) => (await (await app.request("/api/agent/v1/code/sources", { headers: { authorization: `Bearer ${k}` } })).json()) as CodeSources;
    expect(await sources(key)).toMatchObject({ on: true, runner: "ok", reason: null, repositories: [{ folder: "common" }, { folder: "web" }] });
    expect(await sources(stranger)).toMatchObject({ reason: "none", repositories: [] });
  });

  it("a search over both: an accent in an old encoding, what is excluded never, the submodule by its repository", async () => {
    const a = await done("grep", { pattern: "attività|export|SECRET", output_mode: "content" });
    expect(a.text).toContain("/inkledger/common/src/util.ts\n1:export const util = 1;");
    expect(a.text).toContain("/inkledger/web/src/latin.txt\n1:attività");
    expect(a.text).not.toContain("SECRET_ENV");
    expect(a.text).toContain("1 file of /inkledger/web never read here");
    expect(a.text).toContain(`/inkledger/web/common (a submodule at commit ${common.slice(0, 12)}: it is /inkledger/common, readable by itself`);
    expect(a.sources.map((s) => [s.folder, s.readCommit])).toEqual([["common", common], ["web", web]]);
    // Written down once a day for each, whoever asked.
    expect(await q("SELECT count(*)::int AS n FROM audit_events WHERE action = 'code.read'")).toEqual([{ n: 2 }]);
  });

  it("the history of both, and one file by its path; a repository left to the reader's own computer is said", async () => {
    expect((await done("git", { command: "log --oneline" })).text.split("\n").filter((l) => l.startsWith("/inkledger/"))).toHaveLength(2);
    expect((await done("read", { file_path: "/inkledger/web/src/app.ts" })).text).toContain("1\texport const app = 1;");
    const [{ id }] = await q<{ id: number }>("SELECT id FROM ai_repositories WHERE name = 'web'");
    expect(await done("glob", { pattern: "**/*.ts" }, { local: [id] })).toMatchObject({ text: "/inkledger/common/src/util.ts", skipped: [{ folder: "web", why: "local" }] });
  });

  it("show, diff and blame need one repository: a path says which, else it is asked", async () => {
    for (const command of ["show HEAD", "diff HEAD~1", "blame src/app.ts"]) expect((await post("read", { ...HOLDS, tool: "git", args: { command } })).body).toMatchObject({ status: "refused", code: "badCall", message: expect.stringContaining("common, web") });
    expect((await done("git", { command: "show --stat", repo: "web" })).text).toContain("first of web");
    expect((await done("git", { command: "blame /inkledger/web/src/app.ts" })).text).toContain("1\texport const app = 1;");
  });

  it("a refusal is an answer, not an error; a body that isn't one is", async () => {
    expect(await post("read", { ...HOLDS, tool: "read", args: { file_path: "/inkledger/none/a" } })).toMatchObject({ status: 200, body: { status: "refused", code: "unknown" } });
    expect(await post("read", { ...HOLDS, tool: "glob", args: { pattern: "**" } }, stranger)).toMatchObject({ status: 200, body: { status: "refused", code: "none" } });
    expect(await post("more", { ticket: "x".repeat(32), part: 1 })).toMatchObject({ status: 200, body: { status: "refused", code: "ticketGone" } });
    expect((await post("read", { tool: "ls", args: {} })).status).toBe(400);
    expect((await post("read", { ...HOLDS, tool: "glob", args: { pattern: "**" } }, "ikl_none")).status).toBe(401);
    expect(await post("leave", { ticket: "x".repeat(32) })).toEqual({ status: 200, body: { ok: true } });
    expect((await app.request("/api/agent/v1/code/call", { method: "POST" })).status).toBe(404);
  });

  it("the database not answering is said so, from the key's look-up on, then it reads again", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = vi.spyOn(getDb(), "select").mockImplementation(() => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    });
    expect(await post("read", { ...HOLDS, tool: "read", args: { file_path: "/inkledger/web/src/app.ts" } })).toEqual({ status: 503, body: { error: t("server.agent.databaseGone") } });
    down.mockRestore();
    log.mockRestore();
    expect((await done("read", { file_path: "/inkledger/web/src/app.ts" })).text).toContain("export const app");
  });

  it("a key revoked while its reading is under way gets none of the text; a live one gets it", async () => {
    const ask = () => post<unknown>("read", { ...HOLDS, tool: "grep", args: { pattern: "export const app", output_mode: "content" } });
    held = async (place, call, signal) => {
      const out = await realRun(place, call, signal);
      await q("UPDATE agent_keys SET revoked_at = 1 WHERE key_hash = ?", agentKeyHash(key));
      return out;
    };
    try {
      expect(await ask()).toEqual({ status: 401, body: { error: t("server.agent.badKey") } });
    } finally {
      held = null;
      await q("UPDATE agent_keys SET revoked_at = NULL WHERE key_hash = ?", agentKeyHash(key));
    }
    const live = await ask();
    expect(live.status).toBe(200);
    expect(JSON.stringify(live.body)).toContain("export const app = 1;");
  });

  it("whoever goes away stops what only they waited for", async () => {
    let started: () => void = () => undefined;
    const begun = new Promise<void>((r) => (started = r));
    const stopped = new Promise<unknown>((resolve) => {
      held = (_place, _call, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => (resolve(signal.reason), reject(signal.reason as Error)), { once: true });
          started();
        });
    });
    const url = await listening((r) => app.fetch(r));
    const gone = new AbortController();
    const asked = realFetch(`${url}/api/agent/v1/code/read`, { method: "POST", signal: gone.signal, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ ...HOLDS, tool: "grep", args: { pattern: "only this one" } }) });
    const left = expect(asked).rejects.toThrow();
    await begun;
    gone.abort();
    await left;
    expect(await stopped).toBeDefined();
    held = null;
  });
});
