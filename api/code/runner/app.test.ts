import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { startClaudeSim, type ClaudeSim } from "../../testing/claudeSim";
import { createRunnerApp, type RunnerAppOptions } from "./app";
import type { AgentQuery } from "./agent";
import { createGit } from "./git";
import { RUNNER_PROTOCOL, type RunnerEvent, type RunnerJob } from "./protocol";

// The runner end to end over HTTP (Hono's fetch, no port): the token checked, a job's repositories
// checked out into a run folder that is gone afterwards, the agent's outcome streamed as JSON lines,
// a request that goes away stopping the run, the runner's limit of jobs, host keys and Try access.
// Last, the real Agent SDK spawning the real Claude Code against the Claude simulator with a key it
// refuses: the process, its environment and the refusal mapped to "credential", with no real key.
const TOKEN = "t".repeat(40);
const base = mkdtempSync(join(tmpdir(), "ikl-runner-"));
const src = join(base, "src");
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

beforeAll(() => {
  mkdirSync(join(src, "src"), { recursive: true });
  mkdirSync(join(src, "secrets"));
  writeFileSync(join(src, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(join(src, "secrets/db.yml"), "password: SENTINEL\n");
  gitIn(src, "init", "-q", "-b", "main");
  gitIn(src, "config", "uploadpack.allowFilter", "true");
  gitIn(src, "add", "-A");
  gitIn(src, "commit", "-q", "-m", "one");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const job = (over: Partial<RunnerJob> = {}): RunnerJob => ({
  runId: 11,
  apiKey: "sk-ant-wrong",
  model: "claude-opus-5-5",
  system: "PLAYBOOK",
  prompt: "Plan",
  schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
  deny: ["secrets/**"],
  repos: [{ label: "shop", url: "file://" + src, host: "git.example.it", ip: "10.0.0.7", port: 22, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL", privateKey: "unused", branch: null }],
  maxTurns: 10,
  maxBudgetUsd: 1,
  timeoutMs: 120_000,
  ...over,
});

const runner = (root: string, over: Partial<RunnerAppOptions> = {}) => createRunnerApp({ token: TOKEN, root, git: createGit({ root, protocol: "file" }), query: async function* () {}, path: process.env.PATH ?? "", ...over });
const post = (app: ReturnType<typeof runner>["app"], path: string, body: unknown, o: { token?: string; signal?: AbortSignal } = {}) =>
  app.fetch(new Request("http://runner" + path, { method: "POST", body: JSON.stringify(body), signal: o.signal, headers: { authorization: `Bearer ${o.token ?? TOKEN}`, "content-type": "application/json" } }));
const lines = async (res: Response): Promise<RunnerEvent[]> =>
  (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunnerEvent);

// Real git processes per job: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the AI runner", { timeout: 60_000 }, () => {
  it("refuses a request without its token, and a job that isn't one", async () => {
    const { app } = runner(join(base, "r0"));
    expect((await app.fetch(new Request("http://runner/health"))).status).toBe(401);
    expect((await post(app, "/jobs", job(), { token: "x".repeat(40) })).status).toBe(401);
    expect((await post(app, "/jobs", { ...job(), apiKey: "" })).status).toBe(400);
    expect((await post(app, "/jobs", { ...job(), extra: 1 })).status).toBe(400);
    const health = await app.fetch(new Request("http://runner/health", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(await health.json()).toEqual({ ok: true, protocol: RUNNER_PROTOCOL, running: 0, capacity: 2 });
    // Databases: only the server's address over http(s), a run token, named sources.
    const data = { url: "http://inkledger:47823/api/ai/runs/11/db", token: "d".repeat(43), sources: [{ name: "Orders", rows: true }] };
    expect((await post(app, "/jobs", { ...job(), data: { ...data, token: "short" } })).status).toBe(400);
    expect((await post(app, "/jobs", { ...job(), data: { ...data, url: "file:///etc/passwd" } })).status).toBe(400);
    expect((await post(app, "/jobs", { ...job(), data: { ...data, sources: [] } })).status).toBe(400);
    expect((await post(app, "/jobs", { ...job(), data: { ...data, password: "x" } })).status).toBe(400);
  });

  it("a job: the repository checked out (the denied path not there), the agent's plan streamed back, the run folder gone", async () => {
    const root = join(base, "r1");
    let seen: { cwd?: string; files: string[] } = { files: [] };
    const fake: AgentQuery = async function* ({ options }) {
      seen = { cwd: options.cwd, files: readdirSync(join(options.cwd ?? "", "shop"), { recursive: true }).map(String).sort() };
      yield { type: "system", subtype: "init", tools: ["Glob", "Grep", "Read", "StructuredOutput"], mcp_servers: [] };
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Read", input: { file_path: join(options.cwd ?? "", "shop/src/app.ts") } }] } };
      yield { type: "user", tool_use_result: { file: { filePath: join(options.cwd ?? "", "shop/src/app.ts") } }, message: { content: [{ type: "tool_result", tool_use_id: "1", content: "…" }] } };
      yield { type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.1, structured_output: { summary: "done" }, usage: { input_tokens: 10, output_tokens: 5 } };
    };
    const { app, running } = runner(root, { query: fake });
    const res = await post(app, "/jobs", job());
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const events = await lines(res);
    expect(events[0]).toEqual({ type: "progress", phase: "fetch", turns: 0 });
    expect(events.at(-1)).toEqual({
      type: "done",
      result: { summary: "done" },
      usage: { inputUnits: 10, outputUnits: 5 },
      costUsd: 0.1,
      turns: 2,
      observed: [{ tool: "Read", root: "shop", path: "src/app.ts", ok: true, via: "read" }],
      repos: [{ label: "shop", commit: gitIn(src, "rev-parse", "HEAD") }],
      dataCalls: 0,
    });
    expect(seen.files).toEqual(["src", "src/app.ts"]);
    expect(existsSync(seen.cwd ?? "")).toBe(false);
    expect(readdirSync(join(root, "runs"))).toEqual([]);
    expect(running()).toBe(0);
  });

  it("a repository that can't be fetched ends the job with its code and label, before any agent", async () => {
    let asked = false;
    const { app } = runner(join(base, "r2"), {
      query: async function* () {
        asked = true;
        yield { type: "system", subtype: "init", tools: [], mcp_servers: [] };
      },
    });
    const events = await lines(await post(app, "/jobs", job({ repos: [{ ...job().repos[0], branch: "nope" }] })));
    expect(events.at(-1)).toEqual({ type: "failed", code: "repoRef", repo: "shop", usage: null });
    expect(asked).toBe(false);
  });

  it("the request gone: the agent is told to stop, the run ends cancelled; at its limit the runner says busy", async () => {
    let release: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (release = resolve));
    const waiting: AgentQuery = async function* ({ options }) {
      yield { type: "system", subtype: "init", tools: ["Glob", "Grep", "Read", "StructuredOutput"], mcp_servers: [] };
      release();
      await new Promise<void>((resolve) => options.abortController?.signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted");
    };
    let ended: (id: number) => void = () => undefined;
    const over = new Promise<number>((resolve) => (ended = resolve));
    const { app, running } = runner(join(base, "r3"), { query: waiting, capacity: 1, onJobEnd: (id) => ended(id) });
    const leave = new AbortController();
    const res = await post(app, "/jobs", job(), { signal: leave.signal });
    const reading = lines(res).catch(() => []);
    await started;
    expect(running()).toBe(1);
    expect((await post(app, "/jobs", job({ runId: 12 }))).status).toBe(503);
    leave.abort();
    await reading;
    expect(await over).toBe(11);
    expect(running()).toBe(0);
    expect(readdirSync(join(base, "r3", "runs"))).toEqual([]);
  });

  it("host keys as the host shows them, with fingerprints; Try access", async () => {
    const scan = async () => "# 10.0.0.7:22 SSH-2.0-OpenSSH_9.6\n10.0.0.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL\n10.0.0.7 junk\n";
    const { app } = runner(join(base, "r4"), { scan });
    const keys = (await (await post(app, "/hostkeys", { host: "git.example.it", ip: "10.0.0.7", port: 22 })).json()) as { keys: { key: string; fingerprint: string }[] };
    expect(keys.keys).toHaveLength(1);
    expect(keys.keys[0].key).toBe("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL");
    expect(keys.keys[0].fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect((await post(app, "/hostkeys", { host: "-oProxyCommand=x", ip: "10.0.0.7", port: 22 })).status).toBe(400);
    const { url, host, ip, port, hostKey, privateKey, branch } = job().repos[0];
    const repo = { url, host, ip, port, hostKey, privateKey, branch };
    expect(await (await post(app, "/test", repo)).json()).toEqual({ ok: true, commit: gitIn(src, "rev-parse", "HEAD") });
  });

  describe("with the real Agent SDK and Claude Code", () => {
    let sim: ClaudeSim;
    beforeAll(async () => {
      sim = await startClaudeSim({ keys: ["sk-ant-right-key-wxyz"] });
    });
    afterAll(() => sim?.close());

    it("Claude Code runs in the run's folder with the job's key alone: a key Anthropic refuses ends as credential", { timeout: 120_000 }, async () => {
      const { app } = runner(join(base, "r5"), { query, claudeApiUrl: sim.url });
      const events = await lines(await post(app, "/jobs", job()));
      expect(events.at(-1)).toMatchObject({ type: "failed", code: "credential" });
      // The simulator saw the job's key, and only it.
      expect(sim.requests.some((r) => r.keyLast4 === "rong")).toBe(true);
      expect(sim.requests.every((r) => r.keyLast4 === "rong" || r.keyLast4 === null)).toBe(true);
      expect(readdirSync(join(base, "r5", "runs"))).toEqual([]);
    });

    it("with databases: Claude Code has the run's ikl-db tools, each call asks the server with the run's token, the answers reach the model", { timeout: 120_000 }, async () => {
      const KEY = "sk-ant-right-key-wxyz";
      const token = "d".repeat(43);
      const asked: { url: string; auth: string | null; body: unknown }[] = [];
      const dataFetch: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        const body = JSON.parse(await req.text()) as { tool: string };
        asked.push({ url: req.url, auth: req.headers.get("authorization"), body });
        const text = body.tool === "schema" ? "app.orders: id integer, total numeric" : "id\ttotal\n1\t9.50\n1 row";
        return new Response(JSON.stringify({ ok: true, text }), { status: 200, headers: { "content-type": "application/json" } });
      };
      sim.reset();
      sim.next(
        { kind: "tools", calls: [{ name: "mcp__ikl-db__schema", input: { source: "Orders" } }] },
        { kind: "tools", calls: [{ name: "mcp__ikl-db__query", input: { source: "Orders", sql: "SELECT id, total FROM app.orders" } }] },
        { kind: "tools", calls: [{ name: "StructuredOutput", input: { summary: "Batch the export" } }] },
      );
      const { app } = runner(join(base, "r6"), { query, claudeApiUrl: sim.url, dataFetch });
      const data = { url: "http://inkledger:47823/api/ai/runs/11/db", token, sources: [{ name: "Orders", rows: true }] };
      const events = await lines(await post(app, "/jobs", job({ apiKey: KEY, data })));
      expect(events.at(-1)).toMatchObject({ type: "done", result: { summary: "Batch the export" }, dataCalls: 2, observed: [] });
      expect(asked).toEqual([
        { url: data.url, auth: `Bearer ${token}`, body: { tool: "schema", source: "Orders", table: null, filter: null } },
        { url: data.url, auth: `Bearer ${token}`, body: { tool: "query", source: "Orders", sql: "SELECT id, total FROM app.orders" } },
      ]);
      // The model was given both tools, and read each answer; the run's token never reached it.
      const toolsSent = sim.requests.map((r) => (Array.isArray(r.body?.tools) ? (r.body.tools as { name: string }[]).map((t) => t.name) : [])).find((n) => n.length) ?? [];
      expect(toolsSent).toEqual(expect.arrayContaining(["mcp__ikl-db__schema", "mcp__ikl-db__query", "Read", "Grep", "Glob"]));
      expect(toolsSent).not.toContain("Bash");
      const said = JSON.stringify(sim.requests.map((r) => r.body));
      expect(said).toContain("app.orders: id integer, total numeric");
      expect(said).toContain("1\\t9.50");
      expect(said).not.toContain(token);
      expect(readdirSync(join(base, "r6", "runs"))).toEqual([]);
    });
  });
});
