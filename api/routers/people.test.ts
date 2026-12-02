import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import { jiraSimulator } from "../providers/jira/simulator";

// Two Jira sites the viewer works on, each with someone else's issues besides the viewer's own.
const one = jiraSimulator("https://one.atlassian.net", "acc-me", { pageSize: 2 });
const two = jiraSimulator("https://two.atlassian.net", "acc-me2");
one.addUser("acc-giulia", "Giulia Bianchi");
two.addUser("acc-luca", "Luca Verdi");
one.add("APP-1", "Mine on one");
one.add("APP-2", "Giulia's first", undefined, "acc-giulia");
one.add("APP-3", "Giulia's second", undefined, "acc-giulia");
one.add("APP-4", "Giulia's closed", undefined, "acc-giulia");
one.outside.transition("APP-4", "31");
one.add("APP-5", "Nobody's", undefined, null);
two.add("OPS-1", "Mine on two");
two.add("OPS-2", "Luca's", undefined, "acc-luca");
/** Site two out of reach. */
let twoDown = false;
/** Searches that reached a site (issue reads, not sign-ins). */
const searched: string[] = [];
vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/search")) searched.push(url);
  if (url.startsWith("https://two.") && twoDown) return new Response(JSON.stringify({ errorMessages: ["Service unavailable"] }), { status: 503 });
  return (url.startsWith("https://two.") ? two : one).fetch(input, init);
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

let viewer: Caller;
let plain: Caller;
let c1 = 0;
let c2 = 0;
let otherConn = 0;
let viewerId = 0;

async function callerFor(id: number, sessionId: string): Promise<Caller> {
  const { appRouter } = await import("../router");
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  const [user] = await getDb().select().from(users).where(eq(users.id, id));
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId });
}

const rowsOfIssues = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM issues"))[0].n;
const auditOf = async () => q<{ actor_user_id: number; after: string }>("SELECT actor_user_id, after FROM audit_events WHERE action = 'people.issues' ORDER BY id");

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  const { encrypt } = await import("../lib/crypto");
  const user = async (name: string, permissions: string) => (await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, ?, 'member', ?, ?) RETURNING id", name, name, permissions, Date.now()))[0].id;
  viewerId = await user("lead", '["viewOthersIssues"]');
  const plainId = await user("plain", "[]");
  const conn = async (owner: number, site: string, account: string) =>
    (
      await q<{ id: number }>(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, ?, ?, ?, ?) RETURNING id",
        owner,
        site,
        account,
        JSON.stringify({ deployment: "cloud", authType: "basic", username: `${account}@x.it` }),
        encrypt("token"),
        Date.now(),
      )
    )[0].id;
  c1 = await conn(viewerId, "https://one.atlassian.net", "acc-me");
  c2 = await conn(viewerId, "https://two.atlassian.net", "acc-me2");
  otherConn = await conn(plainId, "https://one.atlassian.net", "acc-plain");
  viewer = await callerFor(viewerId, "session-1");
  plain = await callerFor(plainId, "session-p");
  // The viewer's own catalogue: its issue on each site, and one of Giulia's from a followed project.
  const row = (connectionId: number, id: string, key: string, assignee: string, name: string) =>
    q(
      `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, assignee_name, url, synced_at)
       VALUES (?, ?, ?, ?, ?, 'To Do', 'To Do', 'todo', ?, 'Project', 'Task', 'Medium', '[]', ?, ?, ?, 1)`,
      viewerId, connectionId, id, key, `Issue ${key}`, key.split("-")[0], assignee, name, `https://x.example/browse/${key}`,
    );
  await row(c1, one.issues.get("APP-1")!.id, "APP-1", "acc-me", "Me");
  await row(c2, two.issues.get("OPS-1")!.id, "OPS-1", "acc-me2", "Me");
  await row(c1, "f-1", "APP-9", "acc-giulia", "Giulia Bianchi");
});

beforeEach(async () => {
  const { clearOversightCache } = await import("../issues/oversight");
  clearOversightCache();
  twoDown = false;
  searched.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the Board's People filter (oversight)", () => {
  it("is refused without viewOthersIssues, before any call to a tracker", async () => {
    await expect(plain.people.issues({ who: [{ connectionId: otherConn, remoteId: "acc-giulia" }] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(plain.people.search({ connectionId: otherConn, text: "giulia" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(plain.people.known()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(searched).toEqual([]);
  });

  it("someone else's connection is refused, nothing fetched with it", async () => {
    await expect(viewer.people.issues({ who: [{ connectionId: otherConn, remoteId: "acc-giulia" }] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(viewer.people.search({ connectionId: otherConn, text: "giulia" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(searched).toEqual([]);
  });

  it("groups the people picked by connection: theirs only, every page, closed too, one card per issue, the total said", async () => {
    const r = await viewer.people.issues({
      who: [
        { connectionId: c1, remoteId: "acc-giulia" },
        { connectionId: c2, remoteId: "acc-luca" },
        // Twice: read once.
        { connectionId: c1, remoteId: "acc-giulia" },
      ],
    });
    expect(r.groups.map((g) => [g.connectionId, g.failed, g.cards.map((c) => c.key).sort()])).toEqual([
      [c1, null, ["APP-2", "APP-3", "APP-4"]],
      [c2, null, ["OPS-2"]],
    ]);
    expect(r.total).toBe(4);
    const g1 = r.groups[0];
    expect(g1.people).toEqual([expect.objectContaining({ remoteId: "acc-giulia", count: 3, total: 3, complete: true })]);
    const closed = g1.cards.find((c) => c.key === "APP-4")!;
    expect(closed).toMatchObject({ category: "done", isMine: false, picked: ["acc-giulia"], assignee: { remoteId: "acc-giulia", name: "Giulia Bianchi" } });
    // Pages of two on site one: read to the end.
    expect(searched.filter((u) => u.startsWith("https://one.")).length).toBe(2);
  });

  it("nobody's issues are a pick of their own", async () => {
    const r = await viewer.people.issues({ who: [{ connectionId: c1, remoteId: null }] });
    expect(r.groups[0].cards.map((c) => [c.key, c.assignee, c.picked])).toEqual([["APP-5", null, [null]]]);
  });

  it("a connection that fails is said on its own; the others still answer", async () => {
    twoDown = true;
    const r = await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }, { connectionId: c2, remoteId: "acc-luca" }] });
    expect(r.groups[0]).toMatchObject({ connectionId: c1, failed: null });
    expect(r.groups[0].cards).toHaveLength(3);
    expect(r.groups[1].connectionId).toBe(c2);
    expect(r.groups[1].cards).toEqual([]);
    expect(r.groups[1].failed).toEqual(expect.any(String));
  });

  it("each person read is in the audit log once per session, never my own issues", async () => {
    const before = (await auditOf()).length;
    // Someone not read yet in this file, and the viewer's own account there.
    const who = [{ connectionId: c2, remoteId: null }, { connectionId: c2, remoteId: "acc-me2" }];
    await viewer.people.issues({ who });
    await viewer.people.issues({ who, fresh: true });
    const events = (await auditOf()).slice(before);
    expect(events.map((e) => [e.actor_user_id, JSON.parse(e.after) as unknown])).toEqual([[viewerId, { connectionId: c2, remoteId: null, nobody: true }]]);
  });

  it("never writes a row into the catalogue: reads, searches, a move", async () => {
    const before = await rowsOfIssues();
    await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }, { connectionId: c2, remoteId: "acc-luca" }, { connectionId: c1, remoteId: null }] });
    await viewer.people.search({ connectionId: c1, text: "giul" });
    const card = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }] })).groups[0].cards.find((c) => c.key === "APP-2")!;
    await viewer.issues.transition({ key: card.key, connectionId: c1, remoteId: card.remoteId, toStatus: "Done" });
    expect(await rowsOfIssues()).toBe(before);
    expect(await q("SELECT key FROM issues WHERE key IN ('APP-2', 'APP-3', 'APP-4', 'APP-5', 'OPS-2')")).toEqual([]);
  });

  it("a move of someone else's card reaches the tracker, and the kept list shows it at once", async () => {
    const first = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }] })).groups[0].cards.find((c) => c.key === "APP-3")!;
    expect(first.category).toBe("todo");
    const moved = await viewer.issues.transition({ key: "APP-3", connectionId: c1, remoteId: first.remoteId, toStatus: "In Progress" });
    expect(moved).toMatchObject({ moved: "APP-3", to: "In Progress", category: "doing" });
    expect(one.issues.get("APP-3")!.status.name).toBe("In Progress");
    const reads = searched.length;
    const again = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }] })).groups[0].cards.find((c) => c.key === "APP-3")!;
    expect(again).toMatchObject({ status: "In Progress", category: "doing" });
    expect(searched.length, "from the kept list, not read again").toBe(reads);
  });

  it("a move of someone else's issue the catalogue also holds (a followed project) shows in the kept list too", async () => {
    // Giulia's APP-2 is in the viewer's catalogue as well, by its id on the tracker.
    await q(
      `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, assignee_name, url, synced_at)
       VALUES (?, ?, ?, 'APP-2', 'Followed', 'To Do', 'To Do', 'todo', 'APP', 'App', 'Task', 'Medium', '[]', 'acc-giulia', 'Giulia Bianchi', 'https://one.atlassian.net/browse/APP-2', 1)
       ON CONFLICT DO NOTHING`,
      viewerId, c1, one.issues.get("APP-2")!.id,
    );
    one.outside.transition("APP-2", "11");
    const card = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }] })).groups[0].cards.find((c) => c.key === "APP-2")!;
    expect(card.category).toBe("todo");
    await viewer.issues.transition({ key: "APP-2", connectionId: c1, remoteId: card.remoteId, toStatus: "In Progress" });
    const reads = searched.length;
    const again = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }] })).groups[0].cards.find((c) => c.key === "APP-2")!;
    expect(again).toMatchObject({ status: "In Progress", category: "doing" });
    expect(searched.length, "from the kept list, not read again").toBe(reads);
    await q("DELETE FROM issues WHERE key = 'APP-2'");
  });

  it("keeps a person's issues about 90 seconds; a refresh reads again at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const who = [{ connectionId: c2, remoteId: "acc-luca" }];
    const reads = () => searched.filter((u) => u.startsWith("https://two.")).length;
    await viewer.people.issues({ who });
    expect(reads()).toBe(1);
    vi.setSystemTime(Date.now() + 60_000);
    await viewer.people.issues({ who });
    expect(reads(), "still fresh").toBe(1);
    await viewer.people.issues({ who, fresh: true });
    expect(reads(), "refreshed").toBe(2);
    vi.setSystemTime(Date.now() + 91_000);
    await viewer.people.issues({ who });
    expect(reads(), "stale").toBe(3);
  });

  it("finds people on a connection, and knows those of the viewer's catalogue", async () => {
    const found = await viewer.people.search({ connectionId: c1, text: "bianchi" });
    expect(found).toMatchObject({ failed: null, items: [{ remoteId: "acc-giulia", name: "Giulia Bianchi", isMe: false }] });
    const known = await viewer.people.known();
    expect(known).toEqual(expect.arrayContaining([
      { connectionId: c1, remoteId: "acc-me", name: "Me", count: 1 },
      { connectionId: c1, remoteId: "acc-giulia", name: "Giulia Bianchi", count: 1 },
    ]));
  });

  it("leaves the viewer's own board as it was: issues.all, allSize and the statuses the same after oversight reads and a move", async () => {
    const snap = async () => ({
      // When it was opened and how relevant it is now move with the clock; nothing else may.
      all: (await viewer.issues.all({ scope: "all" })).map((r) => ({ ...r, relevantAt: null, seenAt: null })),
      size: await viewer.issues.allSize({ scope: "all" }),
      statuses: await viewer.buckets.statuses(),
      follows: await viewer.follows.list(),
      mine: (await viewer.issues.all({ scope: "all" })).filter((i) => i.isMine).map((i) => i.key).sort(),
    });
    const before = await snap();
    const card = (await viewer.people.issues({ who: [{ connectionId: c1, remoteId: "acc-giulia" }, { connectionId: c2, remoteId: "acc-luca" }] })).groups[1].cards[0];
    await viewer.issues.transition({ key: card.key, connectionId: c2, remoteId: card.remoteId, toStatus: "Done" });
    expect(await snap()).toEqual(before);
    expect(before.mine).toEqual(["APP-1", "OPS-1"]);
  });
});
