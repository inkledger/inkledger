import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { timeZone } from "@contracts/values";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);
const DAY = 86_400_000;

let userId = 0;
let connRow: import("@db/schema").Connection;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  [{ id: userId }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('mario', 'Mario', 1) RETURNING id");
  const [{ id }] = await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', 'https://fake.example', 'me', '{\"region\":\"eu\"}', 'x', 1) RETURNING id", userId);
  const { connections } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  [connRow] = await (await import("../queries/connection")).getDb().select().from(connections).where(eq(connections.id, id));
});

beforeEach(async () => {
  await q("DELETE FROM followed_projects");
  await q("DELETE FROM issues");
  await q("DELETE FROM notifications");
  await q("DELETE FROM connection_sync");
  // A probe that names no rate limit: the pass spaces no calls (the fake's 10 a second made the
  // 51-issue case wait 15 s of real time); spacing has its own tests (engine.test.ts).
  await q("UPDATE connections SET probe = '{}', probed_at = ? WHERE id = ?", Date.now(), connRow.id);
});

async function setup(seed: Parameters<typeof import("../providers/fake/adapter").fakeTracker>[0], o: Parameters<typeof import("../providers/fake/adapter").fakeTracker>[1] = {}) {
  const { fakeTracker } = await import("../providers/fake/adapter");
  const { bindTracker } = await import("../providers/core/bind");
  const p = fakeTracker(seed, o);
  const b = bindTracker(p, { id: connRow.id, userId, type: "jira", baseUrl: "https://fake.example", remoteAccountId: "me", options: { region: "eu" }, timeZone: timeZone("Europe/Rome"), credential: async () => ({ kind: "token" as const, token: "t" }) });
  const [{ id: follow }] = await q<{ id: number }>("INSERT INTO followed_projects (user_id, connection_id, container_remote_id, key, name, created_at) VALUES (?, ?, 'p-OPS', 'OPS', 'Ops', 1) RETURNING id", userId, connRow.id);
  const { syncFollows } = await import("./follow");
  const pass = (more: { now?: number; maxPages?: number } = {}) => syncFollows(connRow, { background: false, bound: b, ...more });
  return { p, b, follow, pass };
}
const rows = (follow: number) => q<{ key: string; category: string; noticed_at: number | null; handled_at: number | null }>("SELECT key, category, noticed_at, handled_at FROM project_issues WHERE follow_id = ? ORDER BY key", follow);
const project = (follow: number) => q<{ checkpoint: string | null; resume: string | null; first_read_at: number | null; corrected_at: number | null }>("SELECT checkpoint, resume, first_read_at, corrected_at FROM followed_projects WHERE id = ?", follow).then((r) => r[0]);

describe("the follow pass: followed projects", () => {
  it("a first read is silent; then a new issue is news, a status change only a change", async () => {
    const { p, follow, pass } = await setup([{ key: "OPS-1", title: "One" }, { key: "OPS-2", title: "Two", category: "doing" }]);
    expect(await pass()).toEqual({ projects: 1, fresh: 0, news: 0 });
    expect((await rows(follow)).map((r) => [r.key, r.noticed_at])).toEqual([["OPS-1", null], ["OPS-2", null]]);
    expect(await project(follow)).toMatchObject({ resume: null, first_read_at: expect.any(Number), corrected_at: expect.any(Number) });
    p.outside.add("OPS-3", "Opened by a teammate");
    p.outside.move("OPS-2", "done");
    expect((await pass())?.fresh).toBe(1);
    const after = await rows(follow);
    expect(after.map((r) => [r.key, r.category, r.noticed_at !== null])).toEqual([["OPS-1", "todo", false], ["OPS-2", "done", false], ["OPS-3", "todo", true]]);
  });

  it("an issue of the user's own is never news here", async () => {
    const { p, pass } = await setup([{ key: "OPS-1", title: "One" }]);
    await pass();
    p.outside.add("OPS-4", "Assigned to me");
    const [{ remote_id }] = await q<{ remote_id: string }>("SELECT remote_id FROM project_issues WHERE key = 'OPS-1'");
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, ?, 'OPS-4', 'x', 'To Do', 'OPS', 'Ops', 'u', 1)", userId, connRow.id, `r-${Number(remote_id.slice(2)) + 1}`);
    expect((await pass())?.fresh).toBe(0);
  });

  it("reads a few pages per pass and goes on next time; the first read ends only with its last page", async () => {
    const seed = Array.from({ length: 9 }, (_, n) => ({ key: `OPS-${n + 1}`, title: `Issue ${n + 1}` }));
    const { follow, pass } = await setup(seed, { pageSize: 2 });
    await pass({ maxPages: 2 });
    expect(await rows(follow)).toHaveLength(4);
    expect(await project(follow)).toMatchObject({ resume: expect.stringContaining("page"), first_read_at: null, checkpoint: null });
    await pass({ maxPages: 2 });
    await pass({ maxPages: 2 });
    expect(await project(follow)).toMatchObject({ resume: null, first_read_at: expect.any(Number) });
    expect(await rows(follow)).toHaveLength(9);
    // Nothing of the first read is news, though it took three passes.
    expect((await rows(follow)).filter((r) => r.noticed_at !== null)).toEqual([]);
  });

  it("once a week the project is read again in full: what an incremental read missed comes back, not as news", async () => {
    const { follow, pass } = await setup([{ key: "OPS-1", title: "One" }, { key: "OPS-2", title: "Two" }]);
    const t0 = Date.now();
    await pass({ now: t0 });
    await q("DELETE FROM project_issues WHERE key = 'OPS-2'");
    await pass({ now: t0 + DAY });
    expect((await rows(follow)).map((r) => r.key)).toEqual(["OPS-1"]);
    await pass({ now: t0 + 8 * DAY });
    expect((await rows(follow)).map((r) => [r.key, r.noticed_at])).toEqual([["OPS-1", null], ["OPS-2", null]]);
  });

  it("news nobody handled for two weeks is handled by itself", async () => {
    const { p, follow, pass } = await setup([{ key: "OPS-1", title: "One" }]);
    const t0 = Date.now();
    await pass({ now: t0 });
    p.outside.add("OPS-5", "New");
    await pass({ now: t0 + 1000 });
    expect((await rows(follow)).find((r) => r.key === "OPS-5")?.handled_at).toBeNull();
    await pass({ now: t0 + 15 * DAY });
    expect((await rows(follow)).find((r) => r.key === "OPS-5")?.handled_at).not.toBeNull();
  });

  it("one project out of reach never holds back the others", async () => {
    const { b, follow, pass } = await setup([{ key: "OPS-1", title: "One" }, { key: "WEB-1", title: "Web" }]);
    const [{ id: web }] = await q<{ id: number }>("INSERT INTO followed_projects (user_id, connection_id, container_remote_id, key, name, created_at) VALUES (?, ?, 'p-WEB', 'WEB', 'Web', 1) RETURNING id", userId, connRow.id);
    const real = b.containerFeed!;
    b.containerFeed = (m, hint, q2) => (hint.key === "OPS" ? Promise.reject(new Error("project gone")) : real(m, hint, q2));
    try {
      expect(await pass()).toBeNull();
      expect(await rows(follow)).toEqual([]);
      expect((await rows(web)).map((r) => r.key)).toEqual(["WEB-1"]);
    } finally {
      b.containerFeed = real;
    }
  });

  it("a tracker that fails never fails the sync: the pass says nothing and backs off", async () => {
    const { b, pass } = await setup([{ key: "OPS-1", title: "One" }]);
    const real = b.containerFeed;
    b.containerFeed = async () => {
      throw new Error("down");
    };
    expect(await pass()).toBeNull();
    const [state] = await q<{ last_error: string | null }>("SELECT last_error FROM connection_sync WHERE connection_id = ? AND stream = 'follow'", connRow.id);
    expect(state.last_error).toMatch(/down/);
    b.containerFeed = real;
  });
});

describe("the follow pass: issues followed one by one", () => {
  async function followed(p: Awaited<ReturnType<typeof setup>>["p"], key: string, o: { assignee?: string } = {}) {
    const remote = (await p.findIssue({} as never, { key })) as { kind: "found"; issue: { remoteId: string } };
    await q(
      "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_id, project_key, project_name, url, assignee_id, followed, followed_at, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'x', 'To do', 'todo', 'APP', 'App', 'u', ?, 1, ?, 1, 1)",
      userId,
      connRow.id,
      remote.issue.remoteId,
      key,
      o.assignee ?? "",
      Date.now() - DAY,
    );
  }

  it("a status change and a comment by someone else become the Issues tab's notifications", async () => {
    const { p, pass } = await setup([{ key: "APP-1", title: "Theirs" }]);
    await q("DELETE FROM followed_projects");
    await followed(p, "APP-1");
    p.outside.move("APP-1", "doing");
    p.outside.comment("APP-1", "anna", "Looked at it");
    expect((await pass())?.news).toBe(2);
    const news = await q<{ kind: string; detail: string }>("SELECT kind, detail FROM notifications ORDER BY kind");
    expect(news).toEqual([{ kind: "commented", detail: "" }, { kind: "status", detail: "To do → Doing" }]);
    // Asked again with nothing new: nothing twice.
    expect((await pass())?.news).toBe(0);
    expect((await q<{ followed: number }>("SELECT followed FROM issues WHERE key = 'APP-1'"))[0].followed).toBe(1);
  });

  it("an issue of the user's own: refreshed, its news left to their sync", async () => {
    const { p, pass } = await setup([{ key: "APP-1", title: "Mine" }]);
    await q("DELETE FROM followed_projects");
    await followed(p, "APP-1", { assignee: "me" });
    p.outside.assign("APP-1", "me");
    p.outside.move("APP-1", "doing");
    expect((await pass())?.news).toBe(0);
    expect((await q<{ status: string }>("SELECT status FROM issues WHERE key = 'APP-1'"))[0].status).toBe("Doing");
    // Reassigned away: from then on its news is the follow's.
    p.outside.assign("APP-1", "anna");
    p.outside.move("APP-1", "done");
    expect((await pass())?.news).toBe(1);
  });

  it("one the tracker no longer has is marked missing; past the per-pass limit the rest come next time", async () => {
    const { FOLLOWED_ISSUES_PER_PASS } = await import("./follow");
    const seed = Array.from({ length: FOLLOWED_ISSUES_PER_PASS + 1 }, (_, n) => ({ key: `APP-${n + 1}`, title: `Theirs ${n + 1}` }));
    const { p, pass } = await setup(seed);
    await q("DELETE FROM followed_projects");
    for (const s of seed) await followed(p, s.key);
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, followed, synced_at) VALUES (?, ?, 'nope', 'APP-999', 'x', 'To do', 'APP', 'App', 'u', 1, 0)", userId, connRow.id);
    await pass();
    expect((await q<{ gone_reason: string }>("SELECT gone_reason FROM issues WHERE key = 'APP-999'"))[0].gone_reason).toBe("missing");
    const last = `APP-${FOLLOWED_ISSUES_PER_PASS + 1}`;
    const before = (await q<{ synced_at: number }>("SELECT synced_at FROM issues WHERE key = ?", last))[0].synced_at;
    await pass();
    expect(Number((await q<{ synced_at: number }>("SELECT synced_at FROM issues WHERE key = ?", last))[0].synced_at)).toBeGreaterThan(Number(before));
  });
});

describe("a reconciliation leaves issues followed one by one alone", () => {
  it("a full pass that doesn't list a followed issue never marks it missing; another one it does", async () => {
    const { b } = await setup([{ key: "OPS-1", title: "Mine" }]);
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, followed, synced_at) VALUES (?, ?, 'gone-1', 'APP-7', 'x', 'To Do', 'APP', 'App', 'u', 1, 1), (?, ?, 'gone-2', 'APP-8', 'x', 'To Do', 'APP', 'App', 'u', 0, 1)", userId, connRow.id, userId, connRow.id);
    const { syncIssues } = await import("./issues");
    const { unlimited } = await import("./budget");
    await syncIssues(b, { userId, connectionId: connRow.id }, { since: null, meta: { signal: new AbortController().signal, correlationId: "t" }, budget: unlimited });
    expect(await q("SELECT key, gone_reason FROM issues WHERE key IN ('APP-7', 'APP-8') ORDER BY key")).toEqual([{ key: "APP-7", gone_reason: null }, { key: "APP-8", gone_reason: "missing" }]);
  });
});

describe("the follow pass reads only", () => {
  it("no request but reads reaches the tracker (Jira, simulated)", async () => {
    const { jiraSimulator } = await import("../providers/jira/simulator");
    const { jiraProvider } = await import("../providers/jira/adapter");
    const { bindTracker } = await import("../providers/core/bind");
    const sim = jiraSimulator();
    sim.add("OPS-1", "Theirs", undefined, "acc-other");
    sim.add("APP-1", "Followed", undefined, "acc-other");
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      methods.push((init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase());
      return sim.fetch(input, init);
    });
    try {
      const b = bindTracker(jiraProvider, { id: connRow.id, userId, type: "jira", baseUrl: sim.site, remoteAccountId: sim.me, options: { deployment: "cloud", authType: "basic", username: "sim@example.com" }, timeZone: timeZone("Europe/Rome"), credential: async () => ({ kind: "token" as const, token: "t" }) });
      await q("INSERT INTO followed_projects (user_id, connection_id, container_remote_id, key, name, created_at) VALUES (?, ?, 'OPS', 'OPS', 'Ops', 1)", userId, connRow.id);
      await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, followed, synced_at) VALUES (?, ?, ?, 'APP-1', 'x', 'Done', 'APP', 'App', 'u', 1, 1)", userId, connRow.id, sim.issues.get("APP-1")!.id);
      const { syncFollows } = await import("./follow");
      const out = await syncFollows(connRow, { background: false, bound: b });
      expect(out).toMatchObject({ projects: 1, news: 1 });
      expect(methods.length).toBeGreaterThan(0);
      expect(methods.filter((m) => m !== "GET")).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
