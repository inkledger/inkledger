import { jiraSignIn } from "../testing/signIn";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import type { RemoteIssue } from "../providers/types";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Every call that reached the tracker, after signing in. */
const calls: string[] = [];
/** The projects the tracker lists (null: out of reach). */
let projects: { id: string; key: string; name: string }[] | null = null;
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/myself")) return json({ accountId: "acc-1", displayName: "Mario", avatarUrls: {} });
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    // The site's statuses: one the followed project hasn't used yet.
    if (url.pathname.endsWith("/status")) return json([{ id: "31", name: "Risolta", statusCategory: { key: "done" } }, { id: "40", name: "In revisione", statusCategory: { key: "indeterminate" } }]);
    if (projects && url.pathname.endsWith("/project/search")) return json({ values: projects, isLast: true });
    // The tracker out of reach: what can be followed comes from the catalogue.
    return json({ errorMessages: ["down"] }, 503);
  }),
);

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
let caller: Caller;
let connectionId = 0;
let userId = 0;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);

/** An issue as a feed gives it. */
function remote(n: number, status: { id: string; name: string; category: RemoteIssue["status"]["category"] }, o: Partial<RemoteIssue> = {}): RemoteIssue {
  return {
    remoteId: String(n),
    key: `APP-${n}`,
    url: `${SITE}/browse/APP-${n}`,
    title: `Issue ${n}`,
    type: { id: "task", name: "Task" },
    status: { ...status, categoryOrigin: { by: "native" }, source: { kind: "itemState" } },
    container: { remoteId: "100", key: "APP", name: "App", kind: "project" },
    labels: [],
    assignees: [{ remoteId: "x", name: "Anna" }],
    ...o,
  };
}
const TODO = { id: "1", name: "To Do", category: "todo" as const };
const DOING = { id: "3", name: "In corso", category: "doing" as const };
const BACKLOG = { id: "10", name: "Backlog", category: "backlog" as const };
const DONE = { id: "31", name: "Risolta", category: "done" as const };

async function follow(): Promise<number> {
  await caller.follows.set({ connectionId, remoteIds: ["100"] });
  const [f] = await q<{ id: number }>("SELECT id FROM followed_projects WHERE user_id = ? AND container_remote_id = '100'", userId);
  return f.id;
}

beforeAll(async () => {
  const conn = await import("../queries/connection");
  await conn.resetDbForTests();
  const { appRouter } = await import("../router");
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username: "m@x.it", secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId });
  userId = ctx.user!.id;
  [{ id: connectionId }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ?", userId);
  await q("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (?, '100', 'APP', 'App', 1), (?, 'key:OLD', 'OLD', 'Old', 1)", connectionId, connectionId);
});

beforeEach(async () => {
  await q("DELETE FROM followed_projects");
  calls.length = 0;
});

describe("following projects: which ones", () => {
  it("offers the catalogue's projects known by their real id when the tracker doesn't answer, and follows one by its id", async () => {
    const options = await caller.follows.options({ connectionId });
    expect(options).toMatchObject({ available: true, limit: 20 });
    expect(options.containers.map((c) => [c.remoteId, c.key, c.followed])).toEqual([["100", "APP", false]]);
    await follow();
    expect((await caller.follows.list()).map((f) => [f.key, f.name, f.provider, f.firstRead])).toEqual([["APP", "App", "Jira", false]]);
    expect((await caller.follows.options({ connectionId })).containers[0].followed).toBe(true);
  });

  it("a followed project the tracker no longer lists is still offered, followed (a save never drops it)", async () => {
    await follow();
    await q("UPDATE containers SET remote_id = 'moved' WHERE remote_id = '100'");
    try {
      expect((await caller.follows.options({ connectionId })).containers.map((c) => [c.remoteId, c.followed]).sort()).toEqual([
        ["100", true],
        ["moved", false],
      ]);
    } finally {
      await q("UPDATE containers SET remote_id = '100' WHERE remote_id = 'moved'");
    }
  });

  it("refuses a project the tracker doesn't list, and more than 20 on one connection", async () => {
    await expect(caller.follows.set({ connectionId, remoteIds: ["999"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.follows.set({ connectionId, remoteIds: Array.from({ length: 21 }, (_, i) => String(i)) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("an empty set stops following, its issues going with it", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO)], { newSince: null });
    await caller.follows.set({ connectionId, remoteIds: [] });
    expect(await caller.follows.list()).toEqual([]);
    expect(await q("SELECT id FROM project_issues")).toEqual([]);
  });
});

describe("following projects: the issues", () => {
  it("a first read is silent; an issue that arrives after it is new until handled", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO), remote(2, DOING)], { newSince: null });
    expect((await caller.follows.count()).count).toBe(0);
    expect(await storeFeedIssues(id, [remote(2, DONE), remote(3, TODO)], { newSince: 0 })).toEqual({ added: 1, fresh: 1 });
    expect((await caller.follows.count()).count).toBe(1);
    const board = await caller.follows.board({ followId: id });
    expect(board.issues.filter((i) => i.isNew).map((i) => i.key)).toEqual(["APP-3"]);
    await caller.follows.markRead({ followId: id });
    expect((await caller.follows.board({ followId: id })).issues.find((i) => i.key === "APP-3")).toMatchObject({ isNew: true, unread: false });
    await caller.follows.handle({ ids: [board.issues.find((i) => i.key === "APP-3")!.id] });
    expect((await caller.follows.count()).count).toBe(0);
  });

  it("an archived connection's news isn't counted (its projects aren't listed)", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO)], { newSince: 0 });
    expect((await caller.follows.count()).count).toBe(1);
    await q("UPDATE connections SET archived_at = 1 WHERE id = ?", connectionId);
    try {
      expect((await caller.follows.count()).count).toBe(0);
      expect(await caller.follows.list()).toEqual([]);
    } finally {
      await q("UPDATE connections SET archived_at = NULL WHERE id = ?", connectionId);
    }
  });

  it("handles every new one at once", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO), remote(2, TODO)], { newSince: 0 });
    expect((await caller.follows.handleAll({ followId: id })).handled).toBe(2);
    expect((await caller.follows.list())[0]).toMatchObject({ shown: 2, fresh: 0 });
  });

  it("an issue taken out of the follow comes back once its status changes, and stays when it goes back", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO)], { newSince: 0 });
    const [row] = (await caller.follows.board({ followId: id })).issues;
    await caller.follows.unfollowIssue({ id: row.id });
    expect((await caller.follows.board({ followId: id })).issues).toEqual([]);
    expect((await caller.follows.count()).count).toBe(0);
    // Read again in the same status: still out.
    await storeFeedIssues(id, [remote(1, TODO, { title: "Renamed" })], { newSince: 0 });
    expect((await caller.follows.board({ followId: id })).issues).toEqual([]);
    // Its status changes: back in; back to the status it was taken out in: stays in.
    await storeFeedIssues(id, [remote(1, DOING)], { newSince: 0 });
    expect((await caller.follows.board({ followId: id })).issues.map((i) => i.status)).toEqual(["In corso"]);
    await storeFeedIssues(id, [remote(1, TODO)], { newSince: 0 });
    expect((await caller.follows.board({ followId: id })).issues.map((i) => i.status)).toEqual(["To Do"]);
  });

  it("refollow brings one back at once", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, TODO)], { newSince: null });
    const [row] = (await caller.follows.board({ followId: id })).issues;
    await caller.follows.unfollowIssue({ id: row.id });
    await caller.follows.refollowIssue({ id: row.id });
    expect((await caller.follows.board({ followId: id })).issues).toHaveLength(1);
  });

  it("a page of 1200 issues is stored in a few statements, at any size, and a second read updates them", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    const { countQueries } = await import("../testing/countQueries");
    const page = Array.from({ length: 1200 }, (_, i) => remote(1000 + i, TODO));
    const counter = countQueries();
    try {
      expect(await storeFeedIssues(id, page, { newSince: null })).toEqual({ added: 1200, fresh: 0 });
      expect(counter.n).toBeLessThanOrEqual(4);
    } finally {
      counter.stop();
    }
    await storeFeedIssues(id, page.map((r) => ({ ...r, title: `${r.title}!` })), { newSince: 0 });
    expect(await q<{ n: number }>("SELECT count(*)::int AS n FROM project_issues WHERE follow_id = ? AND title LIKE '%!' AND noticed_at IS NULL", id)).toEqual([{ n: 1200 }]);
  });

  it("completed issues closed past the keep window go; open ones stay", async () => {
    const id = await follow();
    const { storeFeedIssues, pruneProjectIssues } = await import("../queries/follows");
    const old = Date.now() - 120 * 86_400_000;
    await storeFeedIssues(id, [remote(1, DONE, { statusChangedAt: old as never }), remote(2, DONE), remote(3, TODO, { updatedAt: old as never })], { newSince: null });
    expect(await pruneProjectIssues(id)).toBe(1);
    expect((await caller.follows.board({ followId: id })).issues.map((i) => i.key).sort()).toEqual(["APP-2", "APP-3"]);
  });
});

describe("following projects: the three areas", () => {
  it("proposes by category until the first configuration, without writing; then the user's areas, by id then name", async () => {
    const id = await follow();
    const { storeFeedIssues } = await import("../queries/follows");
    await storeFeedIssues(id, [remote(1, BACKLOG), remote(2, DOING), remote(3, DONE)], { newSince: null });
    const proposed = await caller.follows.statuses({ followId: id });
    expect(proposed.map((s) => [s.name, s.area, s.proposed, s.seen])).toEqual([
      ["Backlog", "parked", true, true],
      ["In corso", "active", true, true],
      ["In revisione", "active", true, false],
      ["Risolta", "completed", true, true],
    ]);
    expect(await q("SELECT * FROM project_status_areas")).toEqual([]);
    expect((await caller.follows.board({ followId: id })).issues.map((i) => [i.key, i.area])).toEqual(expect.arrayContaining([["APP-1", "parked"], ["APP-3", "completed"]]));
    // The user's own: Risolta parked (by id), In corso by its name only.
    await caller.follows.setAreas({ followId: id, areas: [{ statusKey: "31", statusName: "Risolta", area: "parked" }, { statusKey: "old-id", statusName: "in corso", area: "completed" }] });
    const board = await caller.follows.board({ followId: id });
    expect(Object.fromEntries(board.issues.map((i) => [i.key, [i.area, i.unclassified]]))).toEqual({ "APP-1": ["active", true], "APP-2": ["completed", false], "APP-3": ["parked", false] });
    expect((await caller.follows.statuses({ followId: id })).find((s) => s.name === "Backlog")).toMatchObject({ area: "active", proposed: false, unclassified: true });
  });
});

describe("following an issue", () => {
  it("is inkledger's own: nothing reaches the tracker", async () => {
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, '500', 'OPS-5', 'Theirs', 'To Do', 'OPS', 'Ops', 'u', 1)", userId, connectionId);
    calls.length = 0;
    expect(await caller.issues.follow({ key: "OPS-5", connectionId, follow: true })).toEqual({ key: "OPS-5", followed: true });
    expect(calls).toEqual([]);
    expect((await q<{ followed: number }>("SELECT followed FROM issues WHERE key = 'OPS-5'"))[0].followed).toBe(1);
    await caller.issues.follow({ key: "OPS-5", connectionId, follow: false });
    expect((await q<{ followed: number; followed_at: unknown }>("SELECT followed, followed_at FROM issues WHERE key = 'OPS-5'"))[0]).toEqual({ followed: 0, followed_at: null });
  });

  it("only an issue of the catalogue, at most 300", async () => {
    await expect(caller.issues.follow({ key: "NOPE-1", connectionId, follow: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await q(
      "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, followed, synced_at) SELECT ?, ?, 'f' || n, 'FOL-' || n, 'x', 'To Do', 'FOL', 'Fol', 'u', 1, 1 FROM generate_series(1, 300) AS n",
      userId,
      connectionId,
    );
    await expect(caller.issues.follow({ key: "OPS-5", connectionId, follow: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // One already followed is followed again without counting itself.
    expect(await caller.issues.follow({ key: "FOL-1", connectionId, follow: true })).toMatchObject({ followed: true });
  });
});

describe("following projects: how often the tracker is asked", () => {
  it("one reading of its projects serves the options, the saves and a new issue's targets; one made since is read again", async () => {
    const reads = () => calls.filter((c) => c.endsWith("/project/search")).length;
    const all = [{ id: "100", key: "APP", name: "App" }, { id: "101", key: "WEB", name: "Web" }];
    projects = all;
    try {
      expect((await caller.follows.options({ connectionId })).containers.map((c) => c.key)).toEqual(["APP", "WEB"]);
      await caller.follows.set({ connectionId, remoteIds: ["100"] });
      await caller.follows.options({ connectionId });
      await caller.follows.set({ connectionId, remoteIds: ["100", "101"] });
      await caller.follows.options({ connectionId });
      await caller.issues.createTargets();
      expect(reads()).toBe(1);
      // Made on the tracker after that reading: found all the same.
      projects = [...all, { id: "102", key: "NEW", name: "New" }];
      await caller.follows.set({ connectionId, remoteIds: ["100", "101", "102"] });
      expect((await caller.follows.list()).map((f) => f.key)).toEqual(["APP", "NEW", "WEB"]);
      expect(reads()).toBe(2);
      await expect(caller.follows.set({ connectionId, remoteIds: ["999"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      projects = null;
    }
  });
});
