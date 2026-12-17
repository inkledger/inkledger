// Issue planning on the requester's desktop, the server's half (docs/work/ai-layer.md §5, batch 4):
// claiming a waiting run (one winner, an expired claim taken again), the job the app gets, renewing,
// and the outcome checked like a model's answer plus what the app saw the run read; unassignment,
// a new assignee and the purge never leave a desktop's run blocking anyone.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { jiraSignIn } from "../../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
/** The job and the outcome as the desktop app reads and writes them (its Rust tests read the same files). */
const appFixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../../src-tauri/src/ai_local/fixtures/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

/** What Jira says of every issue: its description, one attachment, one comment (each changeable). */
const jira = { description: adf("The export is slow"), comment: "Seen on Monday", attachment: "trace.log" };
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: jira.description } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [{ id: "10001", filename: jira.attachment, mimeType: "text/plain", size: 4 }] } });
  if (url.includes("/comment?")) return json({ startAt: 0, total: 1, comments: [{ id: "1", author: { displayName: "Anna" }, created: "2026-11-03T10:00:00.000+0000", body: adf(jira.comment) }] });
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
});

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { env } = await import("../../lib/env");
const savedSimulator = env.ollamaSimulator;

/** A Jira user signed in through the real flow (their own connection to SITE), with useAi. */
async function signedIn(username: string): Promise<{ id: number; conn: number; c: Caller }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../../context");
  const { user } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!user) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[\"useAi\"]' WHERE id = ?", user.id);
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", user.id);
  return { id: user.id, conn, c: await callerOf(user.id) };
}

async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

/** Issue planning allowed (on the person's desktop: the simulator plays it here), automatic or by hand. */
async function plans(userId: number, trigger: "auto" | "manual") {
  const features = { tidy: { allowed: false, modes: [] }, summary: { allowed: false, modes: [] }, idea: { allowed: false, modes: [] }, planner: { allowed: false, modes: [] }, deskChat: { allowed: false, modes: [] }, planning: { allowed: true, modes: ["localClaude"] }, chatAgent: { allowed: false, modes: [] } };
  await q("DELETE FROM ai_user_policies WHERE user_id = ?", userId);
  await q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (?, '[\"localClaude\"]', ?, ?, 1)", userId, JSON.stringify(features), trigger);
}

let seq = 0;
/** An issue of the person's on their connection (the same tracker id for everyone who holds it). */
async function issue(userId: number, conn: number, key: string, o: { remoteId?: string; category?: string; hidden?: number } = {}) {
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, hidden, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'Slow export', 'To Do', ?, ?, ?, 'Project', ?, ?, 1)",
    userId, conn, o.remoteId ?? `r-${key}`, key, o.category ?? "todo", o.hidden ?? 0, key.split("-")[0], `${SITE}/browse/${key}`, 1_000 + ++seq,
  );
}

let admin: { id: number; c: Caller };
const runs = (key: string) => q<{ id: number; status: string; error_code: string | null; generation: number; pay_mode: string; result: string | null; provenance: string | null; input_units: number; model: string | null; lease_until: number | null }>("SELECT * FROM ai_analyses WHERE issue_key = ? ORDER BY id", key);

/** Planning on the person's desktop, by hand, with Claude Code seen there. */
async function onDesktop(userId: number, trigger: "auto" | "manual" = "manual") {
  await plans(userId, trigger);
  await q("INSERT INTO ai_user_settings (user_id, local_seen_at, local_version, updated_at) VALUES (?, 1, '2.1.336', 1) ON CONFLICT (user_id) DO UPDATE SET local_seen_at = 1", userId);
}

/** The project's folders on the person's computer (Settings › Repository), the issue in the project. */
async function folders(userId: number, conn: number, projectKey: string, paths: { label: string; path: string }[]) {
  const [c] = await q<{ id: number }>("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (?, ?, ?, ?, 1) ON CONFLICT (connection_id, remote_id) DO UPDATE SET key = excluded.key RETURNING id", conn, `c-${projectKey}`, projectKey, projectKey);
  await q("UPDATE issues SET container_id = ? WHERE user_id = ? AND project_key = ?", c.id, userId, projectKey);
  for (const [position, p] of paths.entries()) await q("INSERT INTO container_paths (user_id, container_id, label, path, position) VALUES (?, ?, ?, ?, ?)", userId, c.id, p.label, p.path, position);
  return c.id;
}

const account = async (id: number) => {
  const { userById, withAccess } = await import("../../queries/accounts");
  const found = await userById(id);
  if (!found) throw new Error("no user");
  return withAccess(found);
};

const PLAN = {
  summary: "Cache the export.",
  feasibility: { verdict: "feasible", why: "Small change." },
  limits: [],
  regressions: [],
  steps: [{ title: "Add a cache", files: ["src/export.ts"] }],
  testsToAdd: [],
  openQuestions: [],
  filesRead: ["what the model says it read"],
  confidence: "medium",
};

const outcome = (runId: number, generation: number, o: Partial<import("@contracts/aiLocal").LocalOutcome> = {}): import("@contracts/aiLocal").LocalOutcome => ({
  runId,
  generation,
  outcome: "done",
  errorCode: null,
  result: PLAN,
  observed: [
    { tool: "Read", root: "app", path: "src/export.ts", ok: true, via: "read" },
    { tool: "Read", root: "app", path: ".env", ok: false, via: "asked" },
    { tool: "Grep", root: "API", path: "lib/cache.ts", ok: true, via: "hit" },
  ],
  skipped: [],
  repos: [{ label: "app", remote: "git@example.com:o/app.git", branch: "main", head: "abc123", dirty: false }],
  usage: { inputTokens: 1200, outputTokens: 300 },
  cliVersion: "2.1.336",
  finishedAt: 1,
  ...o,
});

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  await (await import("../../queries/connection")).resetDbForTests();
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('root', 'Root', 'admin', '[]', 1) RETURNING id");
  admin = { id, c: await callerOf(id) };
  await admin.c.ai.scopes.upsert({ trackerType: "jira", trackerBase: SITE, projectKey: "PRJ", denyGlobs: ["fixtures/private/**", "*.sqlite"], addendum: "Prefer small steps.", linkedProjects: ["API"] });
  env.ollamaSimulator = null;
});

afterEach(() => {
  env.ollamaSimulator = null;
  vi.restoreAllMocks();
});

afterAll(() => {
  env.ollamaSimulator = savedSimulator;
});

/** A person planning on their desktop, an issue of theirs with folders for it and the linked project, a run asked by hand. */
async function asked(name: string, key: string) {
  const u = await signedIn(`${name}@x.it`);
  await onDesktop(u.id);
  await issue(u.id, u.conn, key);
  await folders(u.id, u.conn, "PRJ", [{ label: "app", path: "~/code/app" }]);
  await folders(u.id, u.conn, "API", [{ label: "", path: "~/code/api" }]);
  const { id } = await u.c.aiPlanning.analyse({ issueKey: key });
  return { u, id, user: await account(u.id) };
}

describe("claiming a desktop's run", () => {
  it("with the AI switch off, a queued run waits: no claim, it stays queued (not failed as off), and starts once it is on again", async () => {
    const { claimLocal } = await import("./local");
    const { id, user } = await asked("waiting", "PRJ-77");
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'false', 1)");
    try {
      expect(await claimLocal(user)).toBeNull();
      expect((await runs("PRJ-77"))[0]).toMatchObject({ id, status: "queued", pay_mode: "localClaude" });
    } finally {
      await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
    }
    expect(await claimLocal(user)).toMatchObject({ runId: id });
  });

  it("the requester's desktop gets the job: the issue as data on its own, the rules in the playbook, their folders, the deny globs; no one else gets it, nor a second claim", async () => {
    const { claimLocal } = await import("./local");
    const { u, id, user } = await asked("claim", "PRJ-1");
    expect((await runs("PRJ-1"))[0]).toMatchObject({ id, status: "queued", pay_mode: "localClaude" });
    const other = await signedIn("other@x.it");
    await onDesktop(other.id);
    expect(await claimLocal(await account(other.id))).toBeNull();
    const now = Date.now();
    const job = await claimLocal(user, now);
    expect(job).toMatchObject({
      runId: id,
      generation: 1,
      trigger: "manual",
      issue: { key: "PRJ-1", title: "Slow export" },
      roots: [
        { label: "app", path: "~/code/app" },
        { label: "API", path: "~/code/api" },
      ],
      maxTurns: 60,
      leaseUntil: now + 15 * 60_000,
    });
    // Every field the app reads, nothing it doesn't know of.
    expect(Object.keys(job ?? {}).sort()).toEqual(Object.keys(appFixture("job.json")).sort());
    expect(job?.deny).toEqual(expect.arrayContaining([".env", "**/*.pem", "fixtures/private/**", "*.sqlite"]));
    expect(job?.prompt).toContain("The export is slow");
    expect(job?.prompt).toContain("- app: ~/code/app");
    expect(job?.prompt).not.toContain("Prefer small steps.");
    expect(job?.playbook).toContain("Prefer small steps.");
    expect(job?.playbook).toContain("- fixtures/private/**");
    expect(JSON.parse(job?.schema ?? "")).toMatchObject({ type: "object" });
    // Nothing signed for a model: attachments by name.
    expect(job?.prompt).not.toContain("/api/shared/");
    expect((await runs("PRJ-1"))[0]).toMatchObject({ status: "running", generation: 1 });
    expect(await claimLocal(user, now)).toBeNull();
    // Through the router: the caller's own runs only.
    expect(await u.c.aiPlanning.claim()).toBeNull();
    await expect(u.c.aiPlanning.renew({ runId: id, generation: 9 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a claim no longer renewed is taken again with a new generation; the old one can neither renew nor post", async () => {
    const { claimLocal, renewLocal, completeLocal } = await import("./local");
    const { id, user } = await asked("lease", "PRJ-2");
    const now = Date.now();
    const first = await claimLocal(user, now);
    expect(await renewLocal(user, { runId: id, generation: 1 }, now + 60_000)).toBe(now + 60_000 + 15 * 60_000);
    expect(await renewLocal(user, { runId: id, generation: 7 }, now)).toBeNull();
    expect(await claimLocal(user, now + 60_000 + 14 * 60_000)).toBeNull();
    const again = await claimLocal(user, now + 60_000 + 16 * 60_000);
    expect(again).toMatchObject({ runId: id, generation: 2 });
    expect(first?.generation).toBe(1);
    expect(await renewLocal(user, { runId: id, generation: 1 }, now)).toBeNull();
    expect(await completeLocal(user, outcome(id, 1))).toEqual({ accepted: false, status: "running" });
    expect(await completeLocal(user, outcome(id, 2))).toEqual({ accepted: true, status: "done" });
  });

  it("no folders for the project: the run fails saying so; policy moved off the desktop: the run waits for the new way", async () => {
    const { claimLocal } = await import("./local");
    const u = await signedIn("nofolders@x.it");
    await onDesktop(u.id);
    await issue(u.id, u.conn, "PRJ-3");
    await u.c.aiPlanning.analyse({ issueKey: "PRJ-3" });
    expect(await claimLocal(await account(u.id))).toBeNull();
    expect((await runs("PRJ-3"))[0]).toMatchObject({ status: "failed", error_code: "rootsUnavailable" });
    const { user } = await asked("moved", "PRJ-4");
    env.ollamaSimulator = "1";
    expect(await claimLocal(user)).toBeNull();
    expect((await runs("PRJ-4"))[0]).toMatchObject({ status: "queued", pay_mode: "simulator" });
  });
});

describe("how far a desktop's run has got", () => {
  it("a renewal with progress shows the issue's viewers its steps and last file, told at most every 2 s; nothing for a claim no longer held; gone once it ends", async () => {
    const { claimLocal, renewLocal, completeLocal } = await import("./local");
    const { progressOf } = await import("./progress");
    const { subscribe } = await import("../../lib/userEvents");
    const { u, id, user } = await asked("progress", "PRJ-90");
    const now = Date.now();
    await claimLocal(user, now);
    const progress = async () => (await u.c.aiPlanning.get({ issueKey: "PRJ-90" })).active?.progress;
    expect(await progress()).toBeNull();
    const told: number[] = [];
    const off = subscribe(u.id, (s) => void (s.e.type === "analysis" && told.push(s.e.id)), () => undefined);
    try {
      expect(await renewLocal(user, { runId: id, generation: 1, progress: { steps: 3, last: { via: "read", path: "app/src/export.ts" } } }, now + 1_000)).not.toBeNull();
      expect(told).toEqual([id]);
      expect(await progress()).toEqual({ phase: "agent", steps: 3, last: { via: "read", path: "app/src/export.ts" }, at: now + 1_000 });
      // Kept at once, told a moment later only.
      await renewLocal(user, { runId: id, generation: 1, progress: { steps: 5, last: null } }, now + 1_500);
      expect(told).toEqual([id]);
      expect(await progress()).toMatchObject({ steps: 5, last: null });
      await renewLocal(user, { runId: id, generation: 1, progress: { steps: 6, last: null } }, now + 3_000);
      expect(told).toEqual([id, id]);
      // A claim no longer held: neither kept nor told.
      expect(await renewLocal(user, { runId: id, generation: 9, progress: { steps: 99, last: null } }, now + 9_000)).toBeNull();
      expect(await progress()).toMatchObject({ steps: 6 });
      // Through the router, as the app sends it; a refused call is never a way to show.
      await u.c.aiPlanning.renew({ runId: id, generation: 1, progress: { steps: 7, last: { via: "hit", path: "src/a.ts" } } });
      expect(await progress()).toMatchObject({ steps: 7, last: { via: "hit", path: "src/a.ts" } });
      await expect(u.c.aiPlanning.renew({ runId: id, generation: 1, progress: { steps: 8, last: { via: "asked" as "read", path: ".env" } } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      // Without progress (an older app): renewed, nothing shown changes.
      await u.c.aiPlanning.renew({ runId: id, generation: 1 });
      expect(await progress()).toMatchObject({ steps: 7 });
      expect(await completeLocal(user, outcome(id, 1))).toEqual({ accepted: true, status: "done" });
      expect(await progressOf(id)).toBeNull();
      const state = await u.c.aiPlanning.get({ issueKey: "PRJ-90" });
      expect(state.active).toBeNull();
      expect(state.current?.progress).toBeNull();
    } finally {
      off();
    }
  });
});

describe("a desktop run's outcome", () => {
  it("is taken in the shape the app writes it (src-tauri fixture)", async () => {
    const { localOutcomeSchema } = await import("./local");
    expect(localOutcomeSchema.safeParse(appFixture("outcome.json")).success).toBe(true);
  });

  it("a plan is kept with the files the app saw read (not the model's list), the folders' state and the usage; posted twice, kept once", async () => {
    const { claimLocal, completeLocal } = await import("./local");
    const { id, user, u } = await asked("done", "PRJ-10");
    await claimLocal(user);
    expect(await completeLocal(user, outcome(id, 1))).toEqual({ accepted: true, status: "done" });
    const [run] = await runs("PRJ-10");
    expect(run).toMatchObject({ status: "done", error_code: null, input_units: 1200, model: "Claude Code 2.1.336", lease_until: null });
    expect(JSON.parse(run.result ?? "{}").filesRead).toEqual(["app/src/export.ts"]);
    expect(JSON.parse(run.provenance ?? "{}").local).toMatchObject({ roots: ["app", "API"], cliVersion: "2.1.336", calls: 3, refused: 1, repos: [{ label: "app", head: "abc123" }] });
    expect(await completeLocal(user, outcome(id, 1))).toEqual({ accepted: false, status: "done" });
    const state = await u.c.aiPlanning.get({ issueKey: "PRJ-10" });
    expect(state.current?.result.summary).toBe("Cache the export.");
  });

  it("a read the rules forbid fails the run, whatever the app says: a private name, a scope glob, outside the folders, the run's own folder beyond its two files", async () => {
    const { claimLocal, completeLocal } = await import("./local");
    const cases: [string, import("@contracts/aiLocal").LocalObserved][] = [
      ["PRJ-20", { tool: "Read", root: "app", path: "config/.env.local", ok: true, via: "read" }],
      ["PRJ-21", { tool: "Grep", root: "app", path: "fixtures/private/users.csv", ok: true, via: "hit" }],
      ["PRJ-22", { tool: "Glob", root: "API", path: "data/prod.SQLITE", ok: true, via: "listed" }],
      ["PRJ-23", { tool: "Read", root: "elsewhere", path: "notes.txt", ok: true, via: "read" }],
      ["PRJ-24", { tool: "Read", root: "app", path: "../other/secret.txt", ok: true, via: "read" }],
      ["PRJ-25", { tool: "Read", root: "", path: "stolen.txt", ok: true, via: "read" }],
      ["PRJ-26", { tool: "Read", root: "app", path: "/etc/hosts", ok: true, via: "read" }],
    ];
    for (const [key, bad] of cases) {
      const { id, user } = await asked(`deny-${key}`, key);
      await claimLocal(user);
      expect(await completeLocal(user, outcome(id, 1, { observed: [...outcome(id, 1).observed, bad] }))).toEqual({ accepted: true, status: "failed" });
      expect((await runs(key))[0], key).toMatchObject({ status: "failed", error_code: "denyViolation", result: null });
    }
  });

  it("an answer that isn't a plan, the app's own errors, a cancel", async () => {
    const { claimLocal, completeLocal } = await import("./local");
    const ends: [string, Partial<import("@contracts/aiLocal").LocalOutcome>, string, string | null][] = [
      ["PRJ-30", { result: { summary: "only" } }, "failed", "badOutput"],
      ["PRJ-31", { outcome: "failed", errorCode: "noLogin", result: null }, "failed", "noLogin"],
      ["PRJ-32", { outcome: "failed", errorCode: "made-up", result: null }, "failed", "cliFailed"],
      ["PRJ-33", { outcome: "failed", errorCode: "cancelled", result: null }, "cancelled", null],
      ["PRJ-34", { outcome: "failed", errorCode: "noConsent", result: null, observed: [] }, "failed", "noConsent"],
    ];
    for (const [key, o, status, code] of ends) {
      const { id, user } = await asked(`end-${key}`, key);
      await claimLocal(user);
      await completeLocal(user, outcome(id, 1, o));
      expect((await runs(key))[0], key).toMatchObject({ status, error_code: code });
    }
  });

  it("someone else can't post or renew a run", async () => {
    const { claimLocal, completeLocal, renewLocal } = await import("./local");
    const { id, user } = await asked("mine", "PRJ-40");
    await claimLocal(user);
    const other = await account((await signedIn("thief@x.it")).id);
    expect(await completeLocal(other, outcome(id, 1))).toBeNull();
    expect(await renewLocal(other, { runId: id, generation: 1 })).toBeNull();
  });
});

describe("a desktop's run never blocks anyone", () => {
  it("unassigned before the desktop took it: cancelled; assigned to someone else meanwhile: superseded by theirs", async () => {
    const { planOnAssignedSafely } = await import("./trigger");
    const ann = await signedIn("ann-l@x.it");
    const bob = await signedIn("bob-l@x.it");
    await onDesktop(ann.id, "auto");
    await onDesktop(bob.id, "auto");
    await issue(ann.id, ann.conn, "PRJ-50", { remoteId: "shared-50" });
    await issue(bob.id, bob.conn, "PRJ-50", { remoteId: "shared-50" });
    await issue(ann.id, ann.conn, "PRJ-51");
    await planOnAssignedSafely(ann.id, [{ connectionId: ann.conn, kind: "assigned", issueKey: "PRJ-50" }, { connectionId: ann.conn, kind: "assigned", issueKey: "PRJ-51" }]);
    expect((await runs("PRJ-51")).map((r) => r.status)).toEqual(["queued"]);
    await planOnAssignedSafely(ann.id, [{ connectionId: ann.conn, kind: "unassigned", issueKey: "PRJ-51" }]);
    expect((await runs("PRJ-51"))[0]).toMatchObject({ status: "cancelled", error_code: "unassigned" });
    // PRJ-50 goes to Bob before Ann's desktop ever came back: his run replaces hers.
    await planOnAssignedSafely(bob.id, [{ connectionId: bob.conn, kind: "assigned", issueKey: "PRJ-50" }]);
    const both = await q<{ status: string; requested_by: number }>("SELECT status, requested_by FROM ai_analyses WHERE issue_remote_id = 'shared-50' ORDER BY id");
    expect(both).toEqual([
      { status: "superseded", requested_by: ann.id },
      { status: "queued", requested_by: bob.id },
    ]);
  });

  it("purge: a run a desktop took and stopped renewing ends like one never taken, after 72 hours", async () => {
    const { purgeAi } = await import("./store");
    const u = await signedIn("purge-l@x.it");
    const now = Date.now();
    const row = (key: string, status: string, createdAt: number, leaseUntil: number | null) =>
      q("INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, created_at, lease_until) VALUES ('jira', ?, ?, ?, 'PRJ', ?, ?, 'manual', 'localClaude', ?, 1, ?, ?)", SITE, `pl-${key}`, key, u.id, u.conn, status, createdAt, leaseUntil);
    await row("PRJ-60", "running", now - 73 * 3_600_000, now - 3_600_000);
    await row("PRJ-61", "running", now - 73 * 3_600_000, now + 3_600_000);
    await row("PRJ-62", "running", now - 1 * 3_600_000, now - 3_600_000);
    expect((await purgeAi(now)).expired).toBe(1);
    expect((await runs("PRJ-60"))[0]).toMatchObject({ status: "failed", error_code: "expired" });
    expect((await runs("PRJ-61"))[0].status).toBe("running");
    expect((await runs("PRJ-62"))[0].status).toBe("running");
  });
});

describe("forbiddenRead", () => {
  it("reads the globs as the app reads them; refused attempts never count", async () => {
    const { forbiddenRead } = await import("./local");
    const o = (root: string, path: string, ok = true) => ({ tool: "Read", root, path, ok, via: "read" as const });
    const deny = ["secrets/**", "node_modules", "*.sqlite"];
    expect(forbiddenRead([o("app", "src/a.ts"), o("app", "secrets/x", false), o("", "playbook.md")], ["app"], deny)).toBeNull();
    for (const bad of [o("app", "secrets/x"), o("app", "a/node_modules/b.js"), o("app", "x/DB.sqlite"), o("app", "a/.git/config"), o("app", "k/id_ed25519"), o("app", String.raw`a\..\..\x`), o("x", "a"), o("", "x")]) {
      expect(forbiddenRead([bad], ["app"], deny), JSON.stringify(bad)).toEqual(bad);
    }
    // A slash anchors the glob at the folder's root.
    expect(forbiddenRead([o("app", "a/secrets/x")], ["app"], deny)).toBeNull();
  });
});
