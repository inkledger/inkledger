// A coding agent's timers through the agent API (docs/work/agent-tracking.md): starting, the
// Switch/Parallel choice, the user's own actions on them, quiet sessions and auto-stop.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: null } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [{ id: "10001", filename: "shot.png", mimeType: "image/png", size: 4 }] } });
  if (url.includes("/comment?")) return json({ comments: [], total: 0 });
  // The tracker writes (issueWrite.ts), on TRK-* issues only.
  if (url.includes("/issue/NOPE-")) return new Response(JSON.stringify({ errorMessages: ["Issue does not exist"] }), { status: 404 });
  if (url.includes("/issue/TRK-500/comment") && (init?.method ?? "GET").toUpperCase() === "POST") return new Response("upstream down", { status: 502 });
  if (url.includes("/issue/TRK-")) {
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/transitions") && method === "GET")
      return json({ transitions: [{ id: "31", name: "Fatto", to: { id: "3", name: "Fatto", statusCategory: { key: "done", name: "Done" } }, fields: {} }] });
    if (url.includes("/transitions") && method === "POST") return new Response(null, { status: 204 });
    if (url.endsWith("/comment") && method === "POST") return json({ id: "10500", author: { accountId: "a", displayName: "Mario" }, body: "x", created: "2026-12-15T10:00:00.000+0000", updated: "2026-12-15T10:00:00.000+0000" });
    if (url.includes("?fields=")) return new Response(JSON.stringify({ errorMessages: ["gone"] }), { status: 404 });
  }
  return new Response(JSON.stringify({ errorMessages: [`unmocked ${url}`] }), { status: 500 });
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
let app: typeof import("../boot").default;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);

async function signedIn(username: string): Promise<{ userId: number; caller: Caller; conn: number; again: () => Promise<Caller> }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  const { appRouter } = await import("../router");
  // The same session read anew (after a change to the account).
  const again = async () => {
    const now = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
    return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: now.user, sessionId: now.sessionId });
  };
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", ctx.user!.id);
  return { userId: ctx.user!.id, conn, again, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }) };
}

async function issue(userId: number, conn: number, key: string, o: { category?: string; mine?: boolean; summary?: string } = {}) {
  const [{ remote_account_id: me }] = await q<{ remote_account_id: string }>("SELECT remote_account_id FROM connections WHERE id = ?", conn);
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, project_key, project_name, url, synced_at, assignee_id) VALUES (?, ?, ?, ?, ?, 'To Do', ?, 'PRJ', 'Project', ?, 1, ?)",
    userId, conn, `r-${key}-${userId}`, key, o.summary ?? "Mine", o.category ?? "todo", `${SITE}/browse/${key}`, o.mine === false ? "someone-else" : me,
  );
}

const get = (path: string, key: string, headers: Record<string, string> = {}) => app.request(`http://localhost/api/agent/v1${path}`, { headers: { authorization: `Bearer ${key}`, ...headers } });
const body = async <T>(res: Response) => (await res.json()) as T;

const post = (path: string, key: string, payload: unknown) =>
  app.request(`http://localhost/api/agent/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
type Track = { status: string; epoch: number; running?: { issueKey: string }[]; parallelAllowed?: boolean; timer?: { issueKey: string; state: string; owner: string } | null };
const S1 = "session-one-0001";
const S2 = "session-two-0002";

describe("a coding agent's timers", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  let readKey = "";
  const timer = async (k: string) => (await ann.caller.timers.list()).find((t) => t.issueKey === k);
  const track = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/track", key, { project: "web", ...payload });
    expect(res.status).toBe(200);
    return body<Track>(res);
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ann = await signedIn("ann@x.it");
    for (const k of ["PRJ-1", "PRJ-2", "PRJ-3", "PRJ-4", "PRJ-5", "PRJ-6"]) await issue(ann.userId, ann.conn, k);
    key = (await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000", scopes: ["read", "work:write", "timer:write"] })).key;
    readKey = (await ann.caller.agentKeys.create({ label: "inkledger app · http://127.0.0.1:3000", scopes: ["read", "work:write"] })).key;
  });

  it("needs the timer scope", async () => {
    const res = await post("/timers/track", readKey, { issueKey: "PRJ-1", session: S1 });
    expect(res.status).toBe(403);
    expect((await body<{ error: string }>(res)).error).toMatch(/Settings › Agent access › Link again, and allow tracking time/);
  });

  it("starts with nothing else running, labelled as the session's, and the user's pages see it", async () => {
    const r = await track({ issueKey: "PRJ-1", session: S1 });
    expect(r.status).toBe("started");
    const t = await timer("PRJ-1");
    expect(t?.state).toBe("running");
    expect(t?.byAgent).toEqual({ label: "Claude Code · web", live: true });
    // Never held from the user's own pages: they act on it as their own.
    expect(t?.heldElsewhere).toBe(false);
  });

  it("asks Switch or Parallel while another timer runs, and asks again when what runs changed", async () => {
    const ask = await track({ issueKey: "PRJ-2", session: S1 });
    expect(ask.status).toBe("needsChoice");
    expect(ask.running?.map((t) => t.issueKey)).toEqual(["PRJ-1"]);
    expect((await timer("PRJ-2"))).toBeUndefined();
    // The user started something meanwhile: the choice was made on another picture.
    await ann.caller.timers.start({ issueKey: "PRJ-3", mode: "alongside" });
    expect((await track({ issueKey: "PRJ-2", session: S1, mode: "alongside", seenEpoch: ask.epoch })).status).toBe("needsChoice");
    const again = await track({ issueKey: "PRJ-2", session: S1 });
    const ran = await track({ issueKey: "PRJ-2", session: S1, mode: "alongside", seenEpoch: again.epoch });
    expect(ran.status).toBe("started");
    expect((await ann.caller.timers.list()).filter((t) => t.state === "running").map((t) => t.issueKey).sort()).toEqual(["PRJ-1", "PRJ-2", "PRJ-3"]);
  });

  it("switch pauses what runs and asks to log it, as the user's own switch", async () => {
    // They ran ten minutes (a switch away from less than a minute drops it, as the user's own).
    await q("UPDATE timers SET started_at = started_at - 600000 WHERE user_id = ? AND state = 'running'", ann.userId);
    const ask = await track({ issueKey: "PRJ-4", session: S2 });
    const r = await track({ issueKey: "PRJ-4", session: S2, mode: "switch", seenEpoch: ask.epoch });
    expect(r.status).toBe("started");
    const list = await ann.caller.timers.list();
    expect(list.filter((t) => t.state === "running").map((t) => t.issueKey)).toEqual(["PRJ-4"]);
    const open = await q<{ kind: string }>("SELECT kind FROM decisions WHERE user_id = ? AND state = 'open'", ann.userId);
    expect(open.filter((d) => d.kind === "timer-log").length).toBe(3);
  });

  it("the user pauses an agent's timer without taking it over, and the agent never resumes it", async () => {
    await ann.caller.timers.pause({ issueKey: "PRJ-4" });
    const r = await track({ issueKey: "PRJ-4", session: S2 });
    expect(r.status).toBe("paused");
    expect((await timer("PRJ-4"))?.state).toBe("paused");
  });

  it("follows a timer the user's own device runs, never taking it", async () => {
    await ann.caller.timers.start({ issueKey: "PRJ-5", mode: "switch" });
    const before = await timer("PRJ-5");
    const r = await track({ issueKey: "PRJ-5", session: S1 });
    expect(r.status).toBe("following");
    expect((await timer("PRJ-5"))?.byAgent).toBe(before?.byAgent ?? null);
  });

  it("a quiet session's timer is orphaned; an active one following it takes it at its heartbeat", async () => {
    const ask = await track({ issueKey: "PRJ-6", session: S1 });
    expect((await track({ issueKey: "PRJ-6", session: S1, mode: "alongside", seenEpoch: ask.epoch })).status).toBe("started");
    const ask2 = await track({ issueKey: "PRJ-6", session: S2 });
    expect(ask2.status).toBe("following");
    // S1 goes quiet: its lease runs out (as 90 s without a heartbeat would).
    await q("UPDATE timers SET lease_until = ? WHERE user_id = ? AND issue_key = 'PRJ-6'", Date.now() - 1000, ann.userId);
    expect((await timer("PRJ-6"))?.byAgent?.live).toBe(false);
    expect((await timer("PRJ-6"))?.orphaned).toBe(true);
    const hb = await post("/timers/heartbeat", key, { sessions: [S2] });
    expect(hb.status).toBe(200);
    expect((await timer("PRJ-6"))?.byAgent?.live).toBe(true);
  });

  it("stops by itself once the work is done: resolution with commits, closed, no comment waiting", async () => {
    const { savePlan } = await import("../work/store");
    void savePlan;
    await ann.caller.work.savePlan({ issueKey: "PRJ-6", text: "# Plan\nFix it" });
    // Closed but no resolution yet: runs on.
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-6'", ann.userId);
    await post("/timers/heartbeat", key, { sessions: [S2] });
    expect((await timer("PRJ-6"))?.state).toBe("running");
    // A comment of the agent waiting for approval holds it.
    await q("INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_at, updated_at) VALUES (?, 'agent-write', 'x', 'open', ?, ?, ?)", ann.userId, JSON.stringify({ write: "comment", issueKey: "PRJ-6", text: "Done" }), Date.now(), Date.now());
    const res = await post("/work/resolution", key, { issueKey: "PRJ-6", commits: [{ hash: "abcdef1", repo: "web", date: "2026-12-15", subject: "fix" }] });
    expect(res.status).toBe(200);
    expect((await timer("PRJ-6"))?.state).toBe("running");
    await q("UPDATE decisions SET state = 'resolved' WHERE user_id = ? AND kind = 'agent-write'", ann.userId);
    const hb = await body<{ stopped: string[] }>(await post("/timers/heartbeat", key, { sessions: [S2] }));
    expect(hb.stopped).toEqual(["PRJ-6"]);
    expect((await timer("PRJ-6"))?.state).toBe("paused");
    const asked = await q<{ n: number }>("SELECT count(*)::int AS n FROM decisions WHERE user_id = ? AND kind = 'timer-log' AND state = 'open' AND payload LIKE '%PRJ-6%'", ann.userId);
    expect(asked[0].n).toBe(1);
  });

  it("the user's Play on an issue an agent runs leaves it the agent's", async () => {
    await q("DELETE FROM timers WHERE user_id = ?", ann.userId);
    await q("DELETE FROM agent_tracking WHERE user_id = ?", ann.userId);
    expect((await track({ issueKey: "PRJ-1", session: S1 })).status).toBe("started");
    await ann.caller.timers.start({ issueKey: "PRJ-1" });
    expect((await timer("PRJ-1"))?.byAgent).toEqual({ label: "Claude Code · web", live: true });
  });

  it("release lets go (orphaned, the user's), status lists it for a resumed session; release with stop asks Log time", async () => {
    const r = await body<{ released: string[] }>(await post("/timers/release", key, { session: S1, issueKey: "PRJ-1" }));
    expect(r.released).toEqual(["PRJ-1"]);
    expect((await timer("PRJ-1"))?.orphaned).toBe(true);
    const st = await body<{ orphaned: { issueKey: string }[] }>(await get("/timers?session=session-new-0003&project=web", key));
    expect(st.orphaned.map((t) => t.issueKey)).toEqual(["PRJ-1"]);
    // A new session (after /clear) takes it back, no new run.
    expect((await track({ issueKey: "PRJ-1", session: "session-new-0003" })).status).toBe("running");
    expect((await timer("PRJ-1"))?.byAgent?.live).toBe(true);
    const s = await body<{ stopped: string[] }>(await post("/timers/release", key, { session: "session-new-0003", stop: true }));
    expect(s.stopped).toEqual(["PRJ-1"]);
    expect((await timer("PRJ-1"))?.state).toBe("paused");
  });

  it("never stops the user's own timer, even when the work is done", async () => {
    const { workDone } = await import("./timers");
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-5'", ann.userId);
    await ann.caller.work.savePlan({ issueKey: "PRJ-5", text: "# Plan\nx" });
    await ann.caller.work.saveResolution({ issueKey: "PRJ-5", commits: [{ hash: "abcdef2", repo: "web", date: "2026-12-15", subject: "fix" }] });
    expect(await workDone(ann.userId, ann.conn, "PRJ-5", new Date(0))).toBe(true);
    await ann.caller.timers.start({ issueKey: "PRJ-5", mode: "alongside" });
    expect((await track({ issueKey: "PRJ-5", session: S1 })).status).toBe("following");
    await post("/timers/heartbeat", key, { sessions: [S1] });
    expect((await timer("PRJ-5"))?.state).toBe("running");
  });
});

describe("an agent's tracking follows the timer, and the user's focus stays the user's", () => {
  let bob: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  const A = "session-bob-a001";
  const B = "session-bob-b002";
  const timer = async (k: string) => (await bob.caller.timers.list()).find((t) => t.issueKey === k);
  const rows = async () => (await q<{ issue_key: string; session_id: string }>("SELECT issue_key, session_id FROM agent_tracking WHERE user_id = ? ORDER BY issue_key, session_id", bob.userId)).map((r) => `${r.issue_key} ${r.session_id}`);
  const track = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/track", key, { project: "api", ...payload });
    expect(res.status).toBe(200);
    return body<Track>(res);
  };
  /** Tracked beside whatever runs, as when the user chose Parallel. */
  const tracked = async (issueKey: string, session: string) => {
    const r = await track({ issueKey, session });
    return r.status === "needsChoice" ? track({ issueKey, session, mode: "alongside", seenEpoch: r.epoch }) : r;
  };
  const logAsked = async (k: string) =>
    (await q<{ payload: string }>("SELECT payload FROM decisions WHERE user_id = ? AND kind = 'timer-log' AND state = 'open'", bob.userId)).map((d) => JSON.parse(d.payload) as { issueKey: string; end: string; seconds: number }).find((p) => p.issueKey === k);

  beforeAll(async () => {
    bob = await signedIn("bob@x.it");
    for (const k of ["PRJ-21", "PRJ-22", "PRJ-23", "PRJ-24", "PRJ-25", "PRJ-26", "PRJ-27", "PRJ-28", "PRJ-29"]) await issue(bob.userId, bob.conn, k);
    await issue(bob.userId, bob.conn, "TRK-21", { summary: "Moved by an agent" });
    key = (await bob.caller.agentKeys.create({ label: "inkledger app · http://localhost:3001", scopes: ["read", "work:write", "issues:write", "timer:write"] })).key;
  });

  it("an agent's track never ends the user's TODO; the user's TODO without an issue pauses the agent's timer", async () => {
    const reading = await bob.caller.todos.add({ text: "read the RFC" });
    await bob.caller.todos.startWork({ id: reading.id });
    expect((await track({ issueKey: "PRJ-21", session: A })).status).toBe("started");
    // keepTodo: the user's own focus is not the agent's to end.
    expect(await bob.caller.todos.working()).toMatchObject({ todoId: reading.id, linked: false });
    // Ten minutes on it, so the switch asks to log it (less than a minute is dropped).
    await q("UPDATE timers SET started_at = started_at - 600000 WHERE user_id = ? AND issue_key = 'PRJ-21'", bob.userId);
    const notes = await bob.caller.todos.add({ text: "write the notes" });
    // Never held from the user's own page: the agent's timer pauses as any other ("as today", one focus).
    expect(await bob.caller.todos.startWork({ id: notes.id })).toMatchObject({ linked: false, switchedFrom: { issueKey: "PRJ-21" } });
    expect((await timer("PRJ-21"))?.state).toBe("paused");
    expect(await logAsked("PRJ-21")).toBeDefined();
    // And the agent never resumes what the user paused.
    expect((await track({ issueKey: "PRJ-21", session: A })).status).toBe("paused");
    await bob.caller.todos.stopWork();
  });

  it("the user's stop of an orphaned agent timer ends now with all its time, as any stop", async () => {
    expect((await tracked("PRJ-22", A)).status).toBe("started");
    expect((await track({ issueKey: "PRJ-22", session: B })).status).toBe("following");
    const now = Date.now();
    // An hour running; both sessions went quiet, the later 20 minutes ago: the lease ran out.
    await q("UPDATE timers SET started_at = ?, lease_until = ? WHERE user_id = ? AND issue_key = 'PRJ-22'", now - 3_600_000, now - 1000, bob.userId);
    await q("UPDATE agent_tracking SET last_seen = ? WHERE user_id = ? AND session_id = ?", now - 40 * 60_000, bob.userId, A);
    await q("UPDATE agent_tracking SET last_seen = ? WHERE user_id = ? AND session_id = ?", now - 20 * 60_000, bob.userId, B);
    expect((await timer("PRJ-22"))?.orphaned).toBe(true);
    const r = await bob.caller.timers.stop({ issueKey: "PRJ-22" });
    expect(Math.abs((r.stoppedAt?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(Math.abs(r.seconds - 60 * 60)).toBeLessThanOrEqual(60);
    const asked = await logAsked("PRJ-22");
    expect(Math.abs(new Date(asked?.end ?? 0).getTime() - Date.now())).toBeLessThan(60_000);
    expect(Math.abs((asked?.seconds ?? 0) - 60 * 60)).toBeLessThanOrEqual(60);
  });

  it("the auto-stop of an orphaned agent timer asks to log all its time up to now, as the user's stop", async () => {
    expect((await tracked("PRJ-29", A)).status).toBe("started");
    const now = Date.now();
    // An hour running; the session went quiet 40 minutes ago (as a stale session id would): the lease ran out.
    await q("UPDATE timers SET started_at = ?, lease_until = ? WHERE user_id = ? AND issue_key = 'PRJ-29'", now - 3_600_000, now - 1000, bob.userId);
    await q("UPDATE agent_tracking SET last_seen = ? WHERE user_id = ? AND issue_key = 'PRJ-29'", now - 40 * 60_000, bob.userId);
    expect((await timer("PRJ-29"))?.orphaned).toBe(true);
    await bob.caller.work.savePlan({ issueKey: "PRJ-29", text: "# Plan\nFix it" });
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-29'", bob.userId);
    const res = await post("/work/resolution", key, { issueKey: "PRJ-29", commits: [{ hash: "abcdef2", repo: "api", date: "2026-12-16", subject: "fix" }] });
    expect(res.status).toBe(200);
    expect((await timer("PRJ-29"))?.state).toBe("paused");
    const asked = await logAsked("PRJ-29");
    expect(Math.abs(new Date(asked?.end ?? 0).getTime() - Date.now())).toBeLessThan(60_000);
    expect(Math.abs((asked?.seconds ?? 0) - 60 * 60)).toBeLessThanOrEqual(60);
  });

  it("a live agent timer stopped by the user ends now, whatever the sessions' last activity", async () => {
    expect((await tracked("PRJ-23", A)).status).toBe("started");
    await q("UPDATE timers SET started_at = started_at - 1800000 WHERE user_id = ? AND issue_key = 'PRJ-23'", bob.userId);
    await q("UPDATE agent_tracking SET last_seen = ? WHERE user_id = ? AND issue_key = 'PRJ-23'", Date.now() - 25 * 60_000, bob.userId);
    const r = await bob.caller.timers.stop({ issueKey: "PRJ-23" });
    expect(Math.abs((r.stoppedAt?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(Math.abs(r.seconds - 30 * 60)).toBeLessThanOrEqual(60);
  });

  it("the rows follow the timer: along on a move (merged when both were followed), gone on discard, log, purge and a switch's drop", async () => {
    expect((await tracked("PRJ-25", B)).status).toBe("started");
    expect((await tracked("PRJ-24", A)).status).toBe("started");
    expect((await track({ issueKey: "PRJ-25", session: A })).status).toBe("following");
    await bob.caller.timers.move({ issueKey: "PRJ-24", toIssueKey: "PRJ-25" });
    expect((await rows()).filter((r) => /PRJ-2[45] /.test(r))).toEqual([`PRJ-25 ${A}`, `PRJ-25 ${B}`]);
    await bob.caller.timers.move({ issueKey: "PRJ-25", toIssueKey: "PRJ-24" });
    expect((await rows()).filter((r) => /PRJ-2[45] /.test(r))).toEqual([`PRJ-24 ${A}`, `PRJ-24 ${B}`]);
    await bob.caller.timers.discard({ issueKey: "PRJ-24" });
    expect((await rows()).filter((r) => r.startsWith("PRJ-24 "))).toEqual([]);

    // Logged in full: gone with its timer.
    expect((await tracked("PRJ-26", A)).status).toBe("started");
    await q("UPDATE timers SET started_at = started_at - 600000 WHERE user_id = ? AND issue_key = 'PRJ-26'", bob.userId);
    const stopped = await bob.caller.timers.stop({ issueKey: "PRJ-26" });
    const { claimTimerSeconds, purgeTimerOps } = await import("../routers/timers");
    expect(await claimTimerSeconds(bob.userId, "PRJ-26", stopped.seconds, bob.conn)).not.toBeNull();
    expect((await timer("PRJ-26"))).toBeUndefined();
    expect((await rows()).filter((r) => r.startsWith("PRJ-26 "))).toEqual([]);

    // Switched away from before a whole minute: dropped as a discard, its rows too.
    await q("UPDATE timers SET state = 'paused' WHERE user_id = ? AND state = 'running'", bob.userId);
    expect((await track({ issueKey: "PRJ-27", session: A })).status).toBe("started");
    await bob.caller.timers.start({ issueKey: "PRJ-28", mode: "switch" });
    expect((await timer("PRJ-27"))).toBeUndefined();
    expect((await rows()).filter((r) => r.startsWith("PRJ-27 "))).toEqual([]);

    // A row no timer backs (its timer gone some other way): the daily purge drops it.
    await q("INSERT INTO agent_tracking (user_id, connection_id, issue_key, session_id, key_id, project, started_at, last_seen) SELECT ?, ?, 'PRJ-99', ?, id, 'api', ?, ? FROM agent_keys WHERE user_id = ? AND revoked_at IS NULL LIMIT 1", bob.userId, bob.conn, A, Date.now(), Date.now(), bob.userId);
    await purgeTimerOps();
    expect((await rows()).filter((r) => r.startsWith("PRJ-99 "))).toEqual([]);
  });

  it("a key renamed on the tracker takes its rows along (renameTracking)", async () => {
    const { renameTracking } = await import("../routers/timers");
    const { getDb } = await import("../queries/connection");
    await q("INSERT INTO agent_tracking (user_id, connection_id, issue_key, session_id, key_id, project, started_at, last_seen) SELECT ?, ?, 'OLD-1', s, id, 'api', 1, 1 FROM agent_keys, (VALUES (?), (?)) AS v(s) WHERE user_id = ? AND revoked_at IS NULL", bob.userId, bob.conn, A, B, bob.userId);
    await q("INSERT INTO agent_tracking (user_id, connection_id, issue_key, session_id, key_id, project, started_at, last_seen) SELECT ?, ?, 'NEW-1', ?, id, 'api', 1, 1 FROM agent_keys WHERE user_id = ? AND revoked_at IS NULL", bob.userId, bob.conn, A, bob.userId);
    await renameTracking(getDb(), bob.userId, { connectionId: bob.conn, issueKey: "OLD-1" }, { connectionId: bob.conn, issueKey: "NEW-1" });
    expect((await rows()).filter((r) => /^(OLD|NEW)-1 /.test(r))).toEqual([`NEW-1 ${A}`, `NEW-1 ${B}`]);
    await q("DELETE FROM agent_tracking WHERE user_id = ? AND issue_key = 'NEW-1'", bob.userId);
  });

  it("a track on an issue already closed and resolved answers as usual and never stops: auto-stop is on the change only", async () => {
    await q("UPDATE timers SET state = 'paused' WHERE user_id = ? AND state = 'running'", bob.userId);
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-23'", bob.userId);
    await bob.caller.timers.discard({ issueKey: "PRJ-23" });
    await bob.caller.work.savePlan({ issueKey: "PRJ-23", text: "# Plan\nx" });
    await bob.caller.work.saveResolution({ issueKey: "PRJ-23", commits: [{ hash: "abcdef3", repo: "api", date: "2026-12-15", subject: "fix" }] });
    // Saved well before the tracking (never the same millisecond).
    await q("UPDATE issue_work SET updated_at = updated_at - 600000 WHERE author_id = ? AND issue_key = 'PRJ-23'", bob.userId);
    const r = await track({ issueKey: "PRJ-23", session: A });
    expect(r.status).toBe("started");
    expect(r.timer?.state).toBe("running");
    const hb = await body<{ stopped: string[] }>(await post("/timers/heartbeat", key, { sessions: [A] }));
    expect(hb.stopped).toEqual([]);
    expect((await timer("PRJ-23"))?.state).toBe("running");
  });

  it("an error in the auto-stop check after an approved move leaves the request done, never open again", async () => {
    expect((await tracked("TRK-21", A)).status).toBe("started");
    const asked = await body<{ requestId: string }>(await post("/issue/transition", key, { key: "TRK-21", toStatus: "fatto" }));
    const d = (await bob.caller.decisions.list()).find((x) => x.id === asked.requestId);
    expect(d?.state).toBe("open");
    // The check fails for real: its table is gone for the moment.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await q("ALTER TABLE agent_tracking RENAME TO agent_tracking_away");
    try {
      expect(await bob.caller.decisions.approveAgentWrite({ id: d!.id, revision: d!.revision })).toMatchObject({ status: "done" });
    } finally {
      await q("ALTER TABLE agent_tracking_away RENAME TO agent_tracking");
    }
    expect(warn.mock.calls.some(([m]) => String(m).includes("[agent-timers] auto-stop check of TRK-21"))).toBe(true);
    warn.mockRestore();
    expect((await bob.caller.decisions.list()).find((x) => x.id === d!.id)?.state ?? "gone").not.toBe("open");
    await expect(bob.caller.decisions.approveAgentWrite({ id: d!.id, revision: d!.revision + 1 })).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
