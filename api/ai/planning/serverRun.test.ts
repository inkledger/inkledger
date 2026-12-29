// Issue planning paid with a key, end to end on the server (docs/work/ai-layer.md §4/§7, batch 6): the
// worker sends the run to the AI runner (the real one, in this process: its HTTP side, its git over a
// real repository, a stand-in for the Agent SDK) through the real client; the organisation's units are
// held, then settled with what the run used, or given back. A runner away is a run tried again later;
// a cancel stops the runner too; a read the run's rules forbid voids the plan; a repository not ready,
// none, or a budget used up is said as such.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jiraSignIn } from "../../testing/signIn";
import type { AgentQuery } from "../../code/runner/agent";
import type { RunnerClient } from "../../code/runner/client";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const TOKEN = "r".repeat(40);
const ORG_KEY = "sk-ant-org-key-0001";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

// The repository the runner reads (over file://: a runner built for tests); the server knows it by its ssh address.
const base = mkdtempSync(join(tmpdir(), "ikl-serverrun-"));
const src = join(base, "shop");
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

/** What the stand-in agent does on its next run (the runner's own checks apply to it). */
let agent: AgentQuery;
const seenJobs: { apiKey: string; prompt: string; deny: string[]; schema?: { properties?: Record<string, unknown> }; data?: { url: string; token: string; sources: unknown[] } }[] = [];
let runnerApp: { fetch: (r: Request) => Response | Promise<Response> };
/** A second runner (the real Agent SDK against the Claude simulator), at its own address. */
let runnerWithSdk: { fetch: (r: Request) => Response | Promise<Response> } | null = null;

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("http://runner.test/") || url.startsWith("http://runner-sdk.test/")) {
    const app = url.startsWith("http://runner.test/") ? runnerApp : runnerWithSdk;
    if (!app) throw new Error("no such runner");
    if (url.endsWith("/jobs") && typeof init?.body === "string") {
      const job = JSON.parse(init.body) as { apiKey: string; prompt: string; deny: string[]; schema?: { properties?: Record<string, unknown> }; repos: { url: string }[]; data?: { url: string; token: string; sources: unknown[] } };
      seenJobs.push({ apiKey: job.apiKey, prompt: job.prompt, deny: job.deny, schema: job.schema, data: job.data });
      // The ssh address stands for the local repository on this test's runner.
      job.repos = job.repos.map((r) => ({ ...r, url: "file://" + src }));
      return app.fetch(new Request(url, { ...init, body: JSON.stringify(job) }));
    }
    return app.fetch(new Request(url, init));
  }
  // The runner's database tools calling the server back: its real callback, in this process.
  const callback = /^http:\/\/127\.0\.0\.1:\d+\/api\/ai\/runs\/(\d+)\/db$/.exec(url);
  if (callback) {
    const { runDataRequest } = await import("../data/routes");
    return runDataRequest(callback[1], new Headers(init?.headers).get("authorization"), typeof init?.body === "string" ? init.body : "");
  }
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: adf("The export is slow") } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [] } });
  if (url.includes("/comment?")) return json({ startAt: 0, total: 0, comments: [] });
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
});

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);

async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

let user: { id: number; conn: number; c: Caller };
let admin: Caller;
let repoId: number;
let scopeId: number;
let seq = 0;

const PLAN = { summary: "Batch the export", feasibility: { verdict: "feasible", why: "One query" }, limits: [], regressions: [], steps: [{ title: "Batch it", files: ["src/app.ts"] }], testsToAdd: [], openQuestions: [], filesRead: ["made/up.ts"], confidence: "high" };
const init = { type: "system", subtype: "init", tools: ["Glob", "Grep", "Read", "StructuredOutput"], mcp_servers: [] };
const reads = (cwd: string, rel: string) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: join(cwd, rel) } }] } },
  { type: "user", tool_use_result: { file: { filePath: join(cwd, rel) } }, message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "…" }] } },
];
const success = (out: unknown) => ({ type: "result", subtype: "success", is_error: false, num_turns: 4, total_cost_usd: 0.2, structured_output: out, usage: { input_tokens: 9_000, output_tokens: 1_000 } });
const planning = (msgs: (cwd: string) => unknown[]): AgentQuery =>
  async function* ({ options }) {
    for (const m of msgs(options.cwd ?? "")) yield m;
  };

/** A run asked for by hand on a fresh issue of the user's: its id. */
async function asked(payMode: "org" | "personal" = "org"): Promise<{ id: number; key: string }> {
  const key = `PRJ-${++seq}`;
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, hidden, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'Slow export', 'To Do', 'todo', 0, 'PRJ', 'Project', ?, ?, 1)",
    user.id, user.conn, `r-${key}`, key, `${SITE}/browse/${key}`, 1_000 + seq,
  );
  const out = await user.c.aiPlanning.analyse({ issueKey: key, connectionId: user.conn });
  const [run] = await q<{ id: number; pay_mode: string }>("SELECT id, pay_mode FROM ai_analyses WHERE issue_key = ?", key);
  expect(out, JSON.stringify(out)).toBeTruthy();
  expect(run.pay_mode).toBe(payMode);
  return { id: run.id, key };
}
const runRow = async (id: number) => (await q<{ status: string; error_code: string | null; result: string | null; model: string | null; reserved_units: number; provenance: string | null; input_units: number; next_attempt_at: number | null }>("SELECT * FROM ai_analyses WHERE id = ?", id))[0];
const orgUse = async () => (await q<{ runs: number; input: number; output: number; reserved: number }>("SELECT coalesce(sum(runs),0)::int AS runs, coalesce(sum(input_units),0)::int AS input, coalesce(sum(output_units),0)::int AS output, coalesce(sum(reserved_units),0)::int AS reserved FROM ai_usage_daily WHERE paid_by = 'org'"))[0];

beforeAll(async () => {
  mkdirSync(join(src, "src"), { recursive: true });
  mkdirSync(join(src, "secrets"));
  writeFileSync(join(src, "src/app.ts"), "export const app = 1;\n");
  writeFileSync(join(src, "secrets/db.yml"), "password: SENTINEL\n");
  gitIn(src, "init", "-q", "-b", "main");
  gitIn(src, "config", "uploadpack.allowFilter", "true");
  gitIn(src, "add", "-A");
  gitIn(src, "commit", "-q", "-m", "one");

  vi.stubGlobal("fetch", fetchMock);
  const { resetDbForTests } = await import("../../queries/connection");
  await resetDbForTests();
  const { env } = await import("../../lib/env");
  env.ollamaSimulator = null;
  const { createRunnerApp } = await import("../../code/runner/app");
  const { createGit } = await import("../../code/runner/git");
  const { runnerClientFor, useRunnerForTests } = await import("../../code/runner/client");
  const root = join(base, "runner");
  runnerApp = createRunnerApp({ token: TOKEN, root, git: createGit({ root, protocol: "file" }), query: (p) => agent(p) }).app;
  useRunnerForTests(runnerClientFor({ url: "http://runner.test", token: TOKEN }));

  const [{ id: adminId }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('root', 'Root', 'admin', '[]', 1) RETURNING id");
  admin = await callerOf(adminId);
  const { setServerSetting } = await import("../../lib/serverSettings");
  await setServerSetting("ai.providers", { ollama: { enabled: true }, claude: { enabled: true, model: "claude-opus-5-5", effort: "medium" } });
  const scope = await admin.ai.scopes.upsert({ trackerType: "jira", trackerBase: SITE, projectKey: "PRJ", denyGlobs: ["secrets/**"], addendum: "", linkedProjects: [] });
  scopeId = scope.id;

  // Mario: issue planning paid by the organisation's key assigned to him.
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username: "mario@x.it", secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../../context");
  const { user: u } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!u) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[\"useAi\"]' WHERE id = ?", u.id);
  const NOT = { allowed: false, modes: [] };
  const features = { tidy: NOT, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: { allowed: true, modes: ["org"] }, chatAgent: NOT };
  await q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (?, '[\"org\"]', ?, 'manual', 1)", u.id, JSON.stringify(features));
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", u.id);
  user = { id: u.id, conn, c: await callerOf(u.id) };
  const { assignOrgKey, createOrgKey } = await import("../keys");
  const keyId = await createOrgKey({ name: "Team", key: ORG_KEY, monthlyUnitCap: null, createdBy: adminId });
  await assignOrgKey(keyId, [u.id]);

  // The repository, its deploy key made here, its host key trusted, read by PRJ's planning.
  const { createRepo, pinHostKey, setScopeRepos } = await import("../../code/repos/store");
  const { generateDeployKey } = await import("../../code/repos/sshKey");
  const { parseSshAddress } = await import("../../code/repos/sshAddress");
  const repo = await createRepo({ name: "Shop", address: parseSshAddress("git@git.example.it:acme/shop.git"), branch: null, key: generateDeployKey("inkledger Shop"), createdBy: adminId });
  repoId = repo.id;
  await pinHostKey(repo.id, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL", "SHA256:x", adminId);
  await setScopeRepos(scopeId, [repo.id]);
  // The worker's module graph loaded here, under the hook's ceiling, not in the first test's.
  await import("./worker");
});

afterEach(async () => {
  await q("DELETE FROM server_settings WHERE key = 'ai.budgets'");
});
afterAll(async () => {
  (await import("../../code/runner/client")).useRunnerForTests(undefined);
  rmSync(base, { recursive: true, force: true });
});

// Real git processes and a real HTTP stream per run: well under a second alone, several under a full
// parallel suite's load, hence a ceiling above the default (a ceiling, never a wait).
describe("issue planning on the runner", { timeout: 60_000 }, () => {
  it("paid by the organisation: the plan from the runner, the files read as the runner saw them, the units held then settled", async () => {
    const { drainPlanning } = await import("./worker");
    agent = planning((cwd) => [init, ...reads(cwd, "shop/src/app.ts"), success(PLAN)]);
    const before = await orgUse();
    const { id } = await asked();
    expect(await drainPlanning()).toBe(1);
    const run = await runRow(id);
    expect(run.status).toBe("done");
    expect(JSON.parse(run.result ?? "{}").filesRead).toEqual(["src/app.ts"]);
    expect(run.model).toBe("claude-opus-5-5");
    expect(run.reserved_units).toBe(0);
    expect(JSON.parse(run.provenance ?? "{}").runner).toMatchObject({ repos: [{ label: "shop", name: "Shop", commit: gitIn(src, "rev-parse", "HEAD") }], turns: 4, calls: 1, refused: 0 });
    expect(await orgUse()).toEqual({ runs: before.runs + 1, input: before.input + 9_000, output: before.output + 1_000, reserved: 0 });
    // The job: the organisation's key, the repository by its label, the scope's paths never read.
    const job = seenJobs.at(-1);
    expect(job?.apiKey).toBe(ORG_KEY);
    expect(job?.prompt).toContain("- Shop: shop");
    expect(job?.deny).toContain("secrets/**");
    const [repo] = await q<{ status: string; last_commit: string }>("SELECT status, last_commit FROM ai_repositories WHERE id = ?", repoId);
    expect(repo).toEqual({ status: "ok", last_commit: gitIn(src, "rev-parse", "HEAD") });
  });

  it("paid with the person's own key: the job carries it, nothing of the organisation's held or used", async () => {
    const { drainPlanning } = await import("./worker");
    const { setPersonalKey, removePersonalKey } = await import("../keys");
    const NOT = { allowed: false, modes: [] };
    const features = (modes: string[]) => JSON.stringify({ tidy: NOT, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: { allowed: true, modes }, chatAgent: NOT });
    await q("UPDATE ai_user_policies SET modes = ?, features = ? WHERE user_id = ?", JSON.stringify(["personal", "org"]), features(["personal", "org"]), user.id);
    await setPersonalKey(user.id, "sk-ant-personal-key-0002");
    try {
      agent = planning((cwd) => [init, ...reads(cwd, "shop/src/app.ts"), success(PLAN)]);
      const before = await orgUse();
      const own = async () => (await q<{ runs: number; input: number }>("SELECT coalesce(sum(runs),0)::int AS runs, coalesce(sum(input_units),0)::int AS input FROM ai_usage_daily WHERE paid_by = 'personal' AND user_id = ?", user.id))[0];
      const mine = await own();
      const { id } = await asked("personal");
      expect(await drainPlanning()).toBe(1);
      expect(await runRow(id)).toMatchObject({ status: "done", reserved_units: 0 });
      expect(seenJobs.at(-1)?.apiKey).toBe("sk-ant-personal-key-0002");
      expect(await orgUse()).toEqual(before);
      expect(await own()).toEqual({ runs: mine.runs + 1, input: mine.input + 9_000 });
    } finally {
      await removePersonalKey(user.id);
      await q("UPDATE ai_user_policies SET modes = ?, features = ? WHERE user_id = ?", JSON.stringify(["org"]), features(["org"]), user.id);
    }
  });

  it("over the organisation's budget: refused before anything is sent", async () => {
    const { drainPlanning } = await import("./worker");
    const { setServerSetting } = await import("../../lib/serverSettings");
    await setServerSetting("ai.budgets", { runsPerUserDay: null, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: 1_000 });
    const sent = seenJobs.length;
    const before = await orgUse();
    const { id } = await asked();
    await drainPlanning();
    expect(await runRow(id)).toMatchObject({ status: "failed", error_code: "budget", reserved_units: 0 });
    expect(seenJobs.length).toBe(sent);
    expect(await orgUse()).toEqual(before);
  });

  it("the runner away: the run waits to be tried again, its units given back", async () => {
    const { drainPlanning } = await import("./worker");
    const { runnerClientFor, useRunnerForTests, RunnerUnavailable } = await import("../../code/runner/client");
    const real = runnerClientFor({ url: "http://runner.test", token: TOKEN });
    const away: RunnerClient = { ...real, run: () => Promise.reject(new RunnerUnavailable("unreachable")) };
    useRunnerForTests(away);
    try {
      const before = await orgUse();
      const { id } = await asked();
      await drainPlanning({ now: () => Date.now() });
      const run = await runRow(id);
      expect(run).toMatchObject({ status: "queued", error_code: "unreachable", reserved_units: 0 });
      expect(run.next_attempt_at).not.toBeNull();
      expect(await orgUse()).toEqual(before);
      await q("UPDATE ai_analyses SET status = 'cancelled' WHERE id = ?", id);
    } finally {
      useRunnerForTests(real);
    }
  });

  it("the git host's name not resolving for a moment: the run waits to be tried again", async () => {
    const { drainPlanning } = await import("./worker");
    const dns = await import("node:dns/promises");
    vi.mocked(dns.lookup).mockImplementationOnce(() => Promise.reject(Object.assign(new Error("getaddrinfo EAI_AGAIN git.example.it"), { code: "EAI_AGAIN" })));
    const { id } = await asked();
    await drainPlanning({ now: () => Date.now() });
    const run = await runRow(id);
    expect(run).toMatchObject({ status: "queued", error_code: "unreachable" });
    expect(run.next_attempt_at).not.toBeNull();
    await q("UPDATE ai_analyses SET status = 'cancelled' WHERE id = ?", id);
  });

  it("cancelled while the runner works: the runner is told to stop, the run counted as all it held", async () => {
    const { drainPlanning } = await import("./worker");
    let started: () => void = () => undefined;
    const working = new Promise<void>((resolve) => (started = resolve));
    agent = async function* ({ options }) {
      yield init;
      started();
      await new Promise<void>((resolve) => options.abortController?.signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted");
    };
    const before = await orgUse();
    const { id } = await asked();
    const draining = drainPlanning();
    await working;
    expect((await runRow(id)).reserved_units).toBeGreaterThan(0);
    await user.c.aiPlanning.cancel({ id });
    await draining;
    expect(await runRow(id)).toMatchObject({ status: "cancelled", reserved_units: 0 });
    // It may have spent that much before the stop: the organisation's caps count it (only a run never started is given back).
    const { RUN_UNITS_HELD } = await import("./serverRun");
    expect(await orgUse()).toEqual({ ...before, runs: before.runs + 1, input: before.input + RUN_UNITS_HELD });
  });

  it("Anthropic refusing the key: failed as such, what was used still counted", async () => {
    const { drainPlanning } = await import("./worker");
    agent = planning(() => [init, { type: "result", subtype: "error_during_execution", is_error: true, api_error: "authentication_failed", usage: { input_tokens: 10, output_tokens: 0 } }]);
    const before = await orgUse();
    const { id } = await asked();
    await drainPlanning();
    expect(await runRow(id)).toMatchObject({ status: "failed", error_code: "credential", reserved_units: 0 });
    expect(await orgUse()).toEqual({ runs: before.runs + 1, input: before.input + 10, output: before.output, reserved: 0 });
  });

  it("a read the run's rules forbid, as the runner reports it: the plan is void", async () => {
    const { drainPlanning } = await import("./worker");
    const { runnerClientFor, useRunnerForTests } = await import("../../code/runner/client");
    const real = runnerClientFor({ url: "http://runner.test", token: TOKEN });
    useRunnerForTests({
      ...real,
      run: async () => ({ type: "done", result: PLAN, usage: { inputUnits: 5, outputUnits: 5 }, costUsd: 0, turns: 2, observed: [{ tool: "Read", root: "shop", path: "secrets/db.yml", ok: true, via: "read" }], repos: [{ label: "shop", commit: "abc" }], dataCalls: 0 }),
    });
    try {
      const { id } = await asked();
      await drainPlanning();
      expect(await runRow(id)).toMatchObject({ status: "failed", error_code: "denyViolation", result: null, reserved_units: 0 });
    } finally {
      useRunnerForTests(real);
    }
  });

  it("the runner's phase and turns, as they come, are how far the run has got for the issue's viewers; gone once it ends", async () => {
    const { drainPlanning } = await import("./worker");
    const { progressOf } = await import("./progress");
    const { runnerClientFor, useRunnerForTests } = await import("../../code/runner/client");
    const real = runnerClientFor({ url: "http://runner.test", token: TOKEN });
    let runId = 0;
    const seen: unknown[] = [];
    useRunnerForTests({
      ...real,
      run: async (_job, o) => {
        await o.onProgress?.({ type: "progress", phase: "fetch", turns: 0 });
        seen.push(await progressOf(runId));
        await o.onProgress?.({ type: "progress", phase: "agent", turns: 3 });
        seen.push(await progressOf(runId));
        return { type: "done", result: PLAN, usage: { inputUnits: 5, outputUnits: 5 }, costUsd: 0, turns: 3, observed: [{ tool: "Read", root: "shop", path: "src/cart.ts", ok: true, via: "read" }], repos: [{ label: "shop", commit: "abc" }], dataCalls: 0 };
      },
    });
    try {
      const { id } = await asked();
      runId = id;
      await drainPlanning();
      expect(seen).toMatchObject([
        { phase: "fetch", steps: 0, last: null },
        { phase: "agent", steps: 3, last: null },
      ]);
      expect(await runRow(id)).toMatchObject({ status: "done" });
      expect(await progressOf(id)).toBeNull();
    } finally {
      useRunnerForTests(real);
    }
  });

  it("a repository whose host key isn't trusted, or none read: said before anything is spent", async () => {
    const { drainPlanning } = await import("./worker");
    const sent = seenJobs.length;
    await q("UPDATE ai_repositories SET status = 'hostKeyChanged' WHERE id = ?", repoId);
    const a = await asked();
    await drainPlanning();
    expect(await runRow(a.id)).toMatchObject({ status: "failed", error_code: "repoNotReady" });
    await q("UPDATE ai_repositories SET status = 'ok' WHERE id = ?", repoId);
    await q("DELETE FROM ai_scope_repositories WHERE scope_id = ?", scopeId);
    const b = await asked();
    await drainPlanning();
    expect(await runRow(b.id)).toMatchObject({ status: "failed", error_code: "noRepos" });
    expect(seenJobs.length).toBe(sent);
    await q("INSERT INTO ai_scope_repositories (scope_id, repository_id) VALUES (?, ?)", scopeId, repoId);
  });

  it("a branch that isn't there: the repository marked, the run failed with its reason", async () => {
    const { drainPlanning } = await import("./worker");
    await q("UPDATE ai_repositories SET branch = 'nope' WHERE id = ?", repoId);
    try {
      const { id } = await asked();
      await drainPlanning();
      expect(await runRow(id)).toMatchObject({ status: "failed", error_code: "repoRef", reserved_units: 0 });
      const [repo] = await q<{ status: string; error_code: string }>("SELECT status, error_code FROM ai_repositories WHERE id = ?", repoId);
      expect(repo).toEqual({ status: "failed", error_code: "repoRef" });
    } finally {
      await q("UPDATE ai_repositories SET branch = NULL, status = 'ok', error_code = NULL WHERE id = ?", repoId);
    }
  });

  it("a crash left units held: the boot gives them back", async () => {
    const { requeueInterrupted } = await import("./worker");
    const { id } = await asked();
    const before = await orgUse();
    const { reserve } = await import("../usage");
    const [key] = await q<{ id: number }>("SELECT id FROM ai_org_keys LIMIT 1");
    const held = await reserve({ userId: user.id, feature: "planning", provider: "claude", paidBy: "org", orgKeyId: key.id }, 600_000, { runsPerUserDay: null, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: null, keyCap: null });
    await q("UPDATE ai_analyses SET status = 'running', reserved_units = 600000, reserved_day = ?, org_key_id = ? WHERE id = ?", held?.day, key.id, id);
    expect((await orgUse()).reserved).toBe(600_000);
    await requeueInterrupted();
    expect(await runRow(id)).toMatchObject({ status: "queued", reserved_units: 0 });
    expect(await orgUse()).toEqual(before);
    await q("UPDATE ai_analyses SET status = 'cancelled' WHERE id = ?", id);
  });
});

// Both halves of the run's database tools at once: the worker's job to the runner (the real Agent SDK
// spawning the real Claude Code against the Claude simulator), Claude Code calling the run's ikl-db
// tools, the runner asking the server's real callback with the run's token, the server reading the
// database (PGlite as a login would see it) through the sandbox, and the answers reaching the model.
describe("issue planning reading the scope's databases", { timeout: 120_000 }, () => {
  it("the run's tools answered by the server, the plan done, the databases and calls in its provenance; the token dead after", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const { startClaudeSim } = await import("../../testing/claudeSim");
    const { createRunnerApp } = await import("../../code/runner/app");
    const { createGit } = await import("../../code/runner/git");
    const { runnerClientFor, useRunnerForTests } = await import("../../code/runner/client");
    const { serveRunData, useDataConnectorForTests } = await import("../data/runAccess");
    const { createData, noteDataTest, setScopeData } = await import("../data/store");
    const { drainPlanning } = await import("./worker");

    const data = new PGlite();
    await data.exec(`
      CREATE SCHEMA app;
      CREATE TABLE app.orders (id int PRIMARY KEY, total numeric);
      CREATE TABLE app.secrets (id int PRIMARY KEY, token text);
      INSERT INTO app.orders VALUES (1, 9.5), (2, 12);
      INSERT INTO app.secrets VALUES (1, 'SENTINEL-db-row');
      CREATE ROLE planner NOLOGIN; GRANT USAGE ON SCHEMA app TO planner; GRANT SELECT ON app.orders TO planner;
    `);
    useDataConnectorForTests(async (c, _o, run) =>
      run({
        async query(text, values = []) {
          await data.query(`SET ROLE ${c.login}`).catch(() => {});
          try {
            const r = await data.query<unknown[]>(text, [...values], { rowMode: "array" });
            return { rows: r.rows, fields: r.fields.map((f) => ({ name: f.name, tableID: 0, columnID: 0, dataTypeID: f.dataTypeID })) };
          } finally {
            await data.query("RESET ROLE").catch(() => {});
          }
        },
      }),
    );
    const [{ id: adminId }] = await q<{ id: number }>("SELECT id FROM users WHERE username = 'root'");
    const PASSWORD = "pw-SENTINEL-joined";
    const source = await createData({ name: "Orders", host: "10.0.0.9", port: 5432, database: "shop", login: "planner", sslMode: "disable", caCert: null, allowTables: [], denyTables: ["app.secrets"], maskedColumns: [], rowsEnabled: true, rowCap: 5, statementTimeoutMs: 2_000 }, PASSWORD, adminId);
    await noteDataTest(source.id, { ok: true, status: "ok", findings: [], serverVersion: "17" });
    await setScopeData(scopeId, [source.id]);

    const sim = await startClaudeSim({ keys: [ORG_KEY] });
    const root = join(base, "runner-sdk");
    runnerWithSdk = createRunnerApp({ token: TOKEN, root, git: createGit({ root, protocol: "file" }), query, claudeApiUrl: sim.url }).app;
    const real = runnerClientFor({ url: "http://runner.test", token: TOKEN });
    useRunnerForTests(runnerClientFor({ url: "http://runner-sdk.test", token: TOKEN }));
    sim.next(
      { kind: "tools", calls: [{ name: "mcp__ikl-db__schema", input: { source: "Orders" } }] },
      { kind: "tools", calls: [{ name: "mcp__ikl-db__query", input: { source: "Orders", sql: "SELECT id, total FROM app.orders ORDER BY id" } }] },
      { kind: "tools", calls: [{ name: "mcp__ikl-db__query", input: { source: "Orders", sql: "SELECT token FROM app.secrets" } }] },
      { kind: "tools", calls: [{ name: "StructuredOutput", input: PLAN }] },
    );
    try {
      const { id } = await asked();
      expect(await drainPlanning()).toBe(1);
      const run = await runRow(id);
      expect(run.status, run.error_code ?? "").toBe("done");
      expect(JSON.parse(run.provenance ?? "{}").data).toEqual({ sources: ["Orders"], calls: 3 });
      const job = seenJobs.at(-1);
      expect(job?.data).toMatchObject({ url: `http://127.0.0.1:3000/api/ai/runs/${id}/db`, sources: [{ name: "Orders", rows: true }] });
      expect(job?.prompt).toContain("- Orders: schema and rows (at most 5 a query)");
      // What the model read: the schema without the denied table, the rows, the denied table refused in fixed words.
      const said = JSON.stringify(sim.requests.map((r) => r.body));
      expect(said).toContain("app.orders");
      expect(said).toContain("1\\t9.5");
      expect(said).toMatch(/The database refused it: permission denied \(SQLSTATE 42501\)/);
      for (const never of ["SENTINEL-db-row", PASSWORD, job?.data?.token ?? "no token"]) expect(said).not.toContain(never);
      // The run over: its token answers nothing more.
      expect(await serveRunData(id, job?.data?.token ?? "", { tool: "schema", source: "Orders" })).toEqual({ status: 404 });
    } finally {
      await setScopeData(scopeId, []);
      useRunnerForTests(real);
      useDataConnectorForTests(undefined);
      runnerWithSdk = null;
      await sim.close();
      await data.close();
    }
  });

  it("a runner older than the database tools: failed as such before anything is sent; without databases the same runner still serves", async () => {
    const { runnerClientFor, useRunnerForTests } = await import("../../code/runner/client");
    const { createData, noteDataTest, setScopeData } = await import("../data/store");
    const { drainPlanning } = await import("./worker");
    const [{ id: adminId }] = await q<{ id: number }>("SELECT id FROM users WHERE username = 'root'");
    const source = await createData({ name: "Old runner", host: "10.0.0.9", port: 5432, database: "shop", login: "planner", sslMode: "disable", caCert: null, allowTables: [], denyTables: [], maskedColumns: [], rowsEnabled: false, rowCap: 5, statementTimeoutMs: 2_000 }, "pw", adminId);
    await noteDataTest(source.id, { ok: true, status: "ok", findings: [], serverVersion: "17" });
    await setScopeData(scopeId, [source.id]);
    const real = runnerClientFor({ url: "http://runner.test", token: TOKEN });
    useRunnerForTests({ ...real, health: async () => ({ ok: true, protocol: 1, running: 0, capacity: 2 }) });
    const sent = seenJobs.length;
    try {
      const { id } = await asked();
      await drainPlanning();
      expect(await runRow(id)).toMatchObject({ status: "failed", error_code: "runnerOutdated", reserved_units: 0 });
      expect(seenJobs.length).toBe(sent);
      // A source not checked safe (or none) asks nothing of the runner's version.
      await q("UPDATE ai_data_sources SET status = 'unsafe' WHERE id = ?", source.id);
      agent = planning((cwd) => [init, ...reads(cwd, "shop/src/app.ts"), success(PLAN)]);
      const again = await asked();
      await drainPlanning();
      expect((await runRow(again.id)).status).toBe("done");
      expect(seenJobs.at(-1)?.data).toBeUndefined();
    } finally {
      await setScopeData(scopeId, []);
      await q("DELETE FROM ai_data_sources WHERE id = ?", source.id);
      useRunnerForTests(real);
    }
  });
});

describe("the AI in a chat, paid with a key", { timeout: 60_000 }, () => {
  /** Lia: in Mario's chats, may use the chat agent (any key of hers aside). */
  async function lia(): Promise<{ id: number; c: Caller }> {
    const found = await q<{ id: number }>("SELECT id FROM users WHERE username = 'lia'");
    if (found[0]) return { id: found[0].id, c: await callerOf(found[0].id) };
    const NOT = { allowed: false, modes: [] };
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('lia', 'Lia', 'member', '[\"useAi\"]', 1) RETURNING id");
    const features = { tidy: NOT, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: NOT, chatAgent: { allowed: true, modes: ["org"] } };
    await q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (?, '[\"org\"]', ?, 'manual', 1)", id, JSON.stringify(features));
    return { id, c: await callerOf(id) };
  }
  /** Mario's chat policy: the chat agent paid these ways (issue planning by the organisation, as above). */
  async function marioChats(modes: string[]) {
    const NOT = { allowed: false, modes: [] };
    const features = { tidy: NOT, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: { allowed: true, modes: ["org"] }, chatAgent: { allowed: true, modes } };
    await q("UPDATE ai_user_policies SET modes = ?, features = ? WHERE user_id = ?", JSON.stringify([...new Set(["org", ...modes])]), JSON.stringify(features), user.id);
  }
  /** A chat about a fresh issue of Mario's, opened by `opener`, with both in it. */
  async function chatAbout(opener: number, other: number): Promise<number> {
    const key = `PRJ-${++seq}`;
    await q(
      "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, hidden, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'Slow export', 'To Do', 'todo', 0, 'PRJ', 'Project', ?, 1, 1)",
      user.id, user.conn, `r-${key}`, key, `${SITE}/browse/${key}`,
    );
    const [{ id }] = await q<{ id: number }>("INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, created_at, last_message_at) VALUES (?, 'jira', ?, ?, ?, 1, 1) RETURNING id", opener, SITE, `r-${key}`, key);
    for (const u of [opener, other]) await q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)", id, u, u === opener ? "owner" : "member");
    return id;
  }
  let n = 0;
  const say = async (c: Caller, threadId: number, body: string) => (await c.chat.send({ threadId, body, clientNonce: `chat-turn-${++n}` })).id;

  it("paid by the organisation through the host: the job asks for a reply, the reply lands, the usage is the chat agent's", async () => {
    await marioChats(["org"]);
    const l = await lia();
    const t = await chatAbout(l.id, user.id);
    // Lia opened it but has no issue to host with: Mario hosts (the organisation pays, within its caps).
    expect(await l.c.chat.aiJoin({ threadId: t, hostId: user.id })).toEqual({ hostId: user.id });
    const asked = await say(l.c, t, "Does batching break the CSV header?");
    const { id } = await l.c.chat.aiAsk({ threadId: t, messageId: asked });
    agent = planning((cwd) => [init, ...reads(cwd, "shop/src/app.ts"), success({ ...PLAN, reply: "No, the header is written once: https://evil.example/h" })]);
    const { drainPlanning } = await import("./worker");
    const before = await q<{ runs: number }>("SELECT coalesce(sum(runs),0)::int AS runs FROM ai_usage_daily WHERE paid_by = 'org' AND feature = 'chatAgent'");
    expect(await drainPlanning()).toBe(1);
    expect(await runRow(id)).toMatchObject({ status: "done", reserved_units: 0 });
    const job = seenJobs.at(-1);
    expect(job?.apiKey).toBe(ORG_KEY);
    expect(job?.schema?.properties).toHaveProperty("reply");
    expect(job?.prompt).toContain("Lia asked you about this message:");
    const ms = (await l.c.chat.messages({ threadId: t })).messages;
    expect(ms.at(-1)).toMatchObject({ authorId: null, body: "No, the header is written once: (link removed)", ai: { kind: "reply", askedBy: l.id } });
    const after = await q<{ runs: number }>("SELECT coalesce(sum(runs),0)::int AS runs FROM ai_usage_daily WHERE paid_by = 'org' AND feature = 'chatAgent'");
    expect(after[0].runs).toBe(before[0].runs + 1);
  });

  it("someone's own key pays only if they made themselves host", async () => {
    const { setPersonalKey, removePersonalKey } = await import("../keys");
    const l = await lia();
    await marioChats(["personal"]);
    await setPersonalKey(user.id, "sk-ant-personal-key-0003");
    try {
      const t = await chatAbout(l.id, user.id);
      // Lia can't make Mario host: his own key would pay.
      await expect(l.c.chat.aiJoin({ threadId: t, hostId: user.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect((await l.c.chat.aiHosts({ threadId: t })).find((h) => h.userId === user.id)).toMatchObject({ ready: false, problem: "ownKey" });
      // Mario makes himself host: Lia's questions are his to pay.
      await user.c.chat.aiJoin({ threadId: t });
      agent = planning(() => [init, success({ ...PLAN, reply: "Yes." })]);
      await l.c.chat.aiAsk({ threadId: t, messageId: await say(l.c, t, "Paid by you?") });
      await (await import("./worker")).drainPlanning();
      expect(seenJobs.at(-1)?.apiKey).toBe("sk-ant-personal-key-0003");

      // Made host by Lia while the organisation paid, then his own key: her questions are refused.
      await marioChats(["org"]);
      const u = await chatAbout(l.id, user.id);
      await l.c.chat.aiJoin({ threadId: u, hostId: user.id });
      await marioChats(["personal"]);
      await expect(l.c.chat.aiAsk({ threadId: u, messageId: await say(l.c, u, "Still?") })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      // His own questions are his to pay.
      agent = planning(() => [init, success({ ...PLAN, reply: "Mine." })]);
      await user.c.chat.aiAsk({ threadId: u, messageId: await say(user.c, u, "Mine?") });
    } finally {
      await removePersonalKey(user.id);
      await marioChats(["org"]);
      await q("UPDATE ai_analyses SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    }
  });
});
