// A coding agent's timers through the agent API (docs/work/agent-tracking.md): starting and stopping
// confirmed by the user on a card (Switch/Parallel chosen there), the user's own actions on them,
// quiet sessions and auto-stop.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

/** Midday, local: "earlier today" is always today, whatever the hour the suite runs at (it failed at 00:00). */
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12, 0), shouldAdvanceTime: true });
});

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
type Track = { status: string; epoch: number; requestId?: string; timer?: { issueKey: string; state: string; owner: string } | null };
type Status = { requestId: string; status: string; write: string; issueKey: string; result?: Record<string, unknown>; error?: string };

/** The epoch of what a card shows: the highest of the user's timers. */
const epochOf = async (caller: Caller) => Math.max(0, ...(await caller.timers.list()).map((t) => t.epoch));
const decisionOf = async (caller: Caller, id: string) => {
  const d = (await caller.decisions.list()).find((x) => x.id === id);
  if (!d) throw new Error(`no decision ${id}`);
  return d;
};
/** A timer's start approved on its card, as the user chose it (from now, beside what runs, unless said). */
const approveStart = async (caller: Caller, id: string, timer: { from?: string | null; mode?: "switch" | "alongside"; seenEpoch?: number } = {}) => {
  const d = await decisionOf(caller, id);
  return caller.decisions.approveAgentWrite({ id, revision: d.revision, timer: { from: null, seenEpoch: await epochOf(caller), ...timer } });
};
const approveStop = async (caller: Caller, id: string, end?: string) => {
  const d = await decisionOf(caller, id);
  return caller.decisions.approveAgentWrite({ id, revision: d.revision, ...(end ? { stop: { end } } : {}) });
};
/** The open timer-stop card of an issue, if any. */
const stopAsked = async (userId: number, issueKey: string) =>
  (
    await q<{ id: string; payload: string }>("SELECT id, payload FROM decisions WHERE user_id = ? AND kind = 'agent-write' AND state = 'open'", userId)
  ).find((d) => {
    const p = JSON.parse(d.payload) as { write: string; issueKey: string };
    return p.write === "timer-stop" && p.issueKey === issueKey;
  })?.id;
const S1 = "session-one-0001";
const S2 = "session-two-0002";

describe("a coding agent's timers", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  let readKey = "";
  const timer = async (k: string) => (await ann.caller.timers.list()).find((t) => t.issueKey === k);
  const track = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/track", key, { project: "web", confirm: true, ...payload });
    expect(res.status).toBe(200);
    return body<Track>(res);
  };
  /** Asked and approved on the card (beside what runs, unless said): the start's own status. */
  const tracked = async (issueKey: string, session: string, mode?: "switch" | "alongside") => {
    const r = await track({ issueKey, session });
    if (r.status !== "pending") return r;
    const s = await approveStart(ann.caller, r.requestId ?? "", { mode });
    return { status: String(s.result?.status ?? s.status) };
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

  it("starts with nothing else running once the user approves it, labelled as the session's", async () => {
    const r = await track({ issueKey: "PRJ-1", session: S1 });
    expect(r.status).toBe("pending");
    expect(await timer("PRJ-1")).toBeUndefined();
    const s = await approveStart(ann.caller, r.requestId ?? "");
    expect(s).toMatchObject({ status: "done", write: "timer-start", result: { status: "started" } });
    const t = await timer("PRJ-1");
    expect(t?.state).toBe("running");
    expect(t?.byAgent).toEqual({ label: "Claude Code · web", live: true });
    // Never held from the user's own pages: they act on it as their own.
    expect(t?.heldElsewhere).toBe(false);
  });

  it("Switch or Parallel is chosen on the card, and chosen again when what runs changed", async () => {
    const ask = await track({ issueKey: "PRJ-2", session: S1, mode: "alongside", seenEpoch: 1 });
    // An older agent's choice is no answer: the user's is.
    expect(ask.status).toBe("pending");
    expect(await timer("PRJ-2")).toBeUndefined();
    const seen = await epochOf(ann.caller);
    // The user started something meanwhile: the card showed another picture.
    await ann.caller.timers.start({ issueKey: "PRJ-3", mode: "alongside" });
    await expect(approveStart(ann.caller, ask.requestId ?? "", { mode: "alongside", seenEpoch: seen })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await body<Status>(await get(`/issue/write/${ask.requestId}`, key))).status).toBe("pending");
    const ran = await approveStart(ann.caller, ask.requestId ?? "", { mode: "alongside" });
    expect(ran.result?.status).toBe("started");
    expect((await ann.caller.timers.list()).filter((t) => t.state === "running").map((t) => t.issueKey).sort()).toEqual(["PRJ-1", "PRJ-2", "PRJ-3"]);
  });

  it("switch pauses what runs and asks to log it, as the user's own switch", async () => {
    // They ran ten minutes (a switch away from less than a minute drops it, as the user's own).
    await q("UPDATE timers SET started_at = started_at - 600000 WHERE user_id = ? AND state = 'running'", ann.userId);
    expect((await tracked("PRJ-4", S2, "switch")).status).toBe("started");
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
    expect((await tracked("PRJ-6", S1)).status).toBe("started");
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

  it("a heartbeat that adopts nothing tells no page about timers", async () => {
    const { subscribe } = await import("../lib/userEvents");
    const heard: string[] = [];
    const off = subscribe(ann.userId, (s) => heard.push(s.e.type), () => undefined);
    try {
      // S2 owns PRJ-6's live timer: its heartbeats change nothing.
      expect((await post("/timers/heartbeat", key, { sessions: [S2] })).status).toBe(200);
      expect((await post("/timers/heartbeat", key, { sessions: [S2] })).status).toBe(200);
    } finally {
      off();
    }
    expect(heard.filter((type) => type === "timers")).toEqual([]);
  });

  it("asks to stop once the work is done (resolution with commits, closed, no comment waiting), once", async () => {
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
    const hb = await body<{ stopped: string[]; stopAsked: string[] }>(await post("/timers/heartbeat", key, { sessions: [S2] }));
    expect(hb).toMatchObject({ stopped: [], stopAsked: ["PRJ-6"] });
    // Asked, not stopped: it runs until the user approves.
    expect((await timer("PRJ-6"))?.state).toBe("running");
    const card = await stopAsked(ann.userId, "PRJ-6");
    expect(card).toBeDefined();
    // Asked once: the next heartbeat asks nothing more.
    expect((await body<{ stopAsked: string[] }>(await post("/timers/heartbeat", key, { sessions: [S2] }))).stopAsked).toEqual([]);
    expect((await approveStop(ann.caller, card ?? "")).result?.status).toBe("stopped");
    expect((await timer("PRJ-6"))?.state).toBe("paused");
    const asked = await q<{ n: number }>("SELECT count(*)::int AS n FROM decisions WHERE user_id = ? AND kind = 'timer-log' AND state = 'open' AND payload LIKE '%PRJ-6%'", ann.userId);
    expect(asked[0].n).toBe(1);
  });

  it("a stop asked is never lost: it stays open past a day; put off with Later, it is asked again hours after", async () => {
    await issue(ann.userId, ann.conn, "PRJ-8");
    expect((await tracked("PRJ-8", S2)).status).toBe("started");
    await ann.caller.work.savePlan({ issueKey: "PRJ-8", text: "# Plan\nFix it" });
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-8'", ann.userId);
    expect((await post("/work/resolution", key, { issueKey: "PRJ-8", commits: [{ hash: "abcdef2", repo: "web", date: "2026-12-15", subject: "fix" }] })).status).toBe(200);
    await post("/timers/heartbeat", key, { sessions: [S2] });
    const card = await stopAsked(ann.userId, "PRJ-8");
    expect(card).toBeDefined();
    // Back after two days: still there to answer.
    const { endStaleAgentWrites } = await import("./writeRequests");
    await endStaleAgentWrites(ann.userId, Date.now() + 48 * 3_600_000);
    expect(await stopAsked(ann.userId, "PRJ-8")).toBe(card);
    // Later: not asked again at once, asked again once its hours have passed.
    const d = await decisionOf(ann.caller, card ?? "");
    await ann.caller.decisions.dismiss({ id: card ?? "", revision: d.revision });
    await post("/timers/heartbeat", key, { sessions: [S2] });
    expect(await stopAsked(ann.userId, "PRJ-8")).toBeUndefined();
    const { AUTO_STOP_LATER_MS } = await import("./timers");
    await q("UPDATE decisions SET updated_at = ? WHERE id = ?", Date.now() - AUTO_STOP_LATER_MS - 60_000, card);
    await post("/timers/heartbeat", key, { sessions: [S2] });
    expect(await stopAsked(ann.userId, "PRJ-8")).toBeDefined();
    expect((await timer("PRJ-8"))?.state).toBe("running");
  });

  it("the user's Play on an issue an agent runs leaves it the agent's", async () => {
    await q("DELETE FROM timers WHERE user_id = ?", ann.userId);
    await q("DELETE FROM agent_tracking WHERE user_id = ?", ann.userId);
    expect((await tracked("PRJ-1", S1)).status).toBe("started");
    await ann.caller.timers.start({ issueKey: "PRJ-1" });
    expect((await timer("PRJ-1"))?.byAgent).toEqual({ label: "Claude Code · web", live: true });
  });

  it("release lets go (orphaned, the user's), status lists it for a resumed session; a stop is asked, and Log time once approved", async () => {
    const r = await body<{ released: string[] }>(await post("/timers/release", key, { session: S1, issueKey: "PRJ-1" }));
    expect(r.released).toEqual(["PRJ-1"]);
    expect((await timer("PRJ-1"))?.orphaned).toBe(true);
    const st = await body<{ orphaned: { issueKey: string }[] }>(await get("/timers?session=session-new-0003&project=web", key));
    expect(st.orphaned.map((t) => t.issueKey)).toEqual(["PRJ-1"]);
    // A new session (after /clear) takes it back, no new run.
    expect((await track({ issueKey: "PRJ-1", session: "session-new-0003" })).status).toBe("running");
    expect((await timer("PRJ-1"))?.byAgent?.live).toBe(true);
    // An older app's stop is refused: the user would never see it.
    expect((await post("/timers/release", key, { session: "session-new-0003", stop: true })).status).toBe(400);
    const s = await body<{ stopped: string[]; released: string[]; pending: { issueKey: string; requestId: string }[] }>(
      await post("/timers/release", key, { session: "session-new-0003", stop: true, confirm: true }),
    );
    expect(s).toMatchObject({ stopped: [], released: [], pending: [{ issueKey: "PRJ-1" }] });
    expect((await timer("PRJ-1"))?.state).toBe("running");
    expect((await approveStop(ann.caller, s.pending[0].requestId)).result?.status).toBe("stopped");
    expect((await timer("PRJ-1"))?.state).toBe("paused");
  });

  it("never stops the user's own timer by itself, even when the work is done", async () => {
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
    const res = await post("/timers/track", key, { project: "api", confirm: true, ...payload });
    expect(res.status).toBe(200);
    return body<Track>(res);
  };
  /** Tracked beside whatever runs, as when the user approved it with Parallel. */
  const tracked = async (issueKey: string, session: string) => {
    const r = await track({ issueKey, session });
    if (r.status !== "pending") return r;
    const s = await approveStart(bob.caller, r.requestId ?? "");
    return { status: String(s.result?.status ?? s.status) };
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
    expect((await tracked("PRJ-21", A)).status).toBe("started");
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

  it("the auto-stop of an orphaned agent timer, approved, asks to log all its time up to when it was asked", async () => {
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
    expect((await timer("PRJ-29"))?.state).toBe("running");
    const card = await stopAsked(bob.userId, "PRJ-29");
    expect((await approveStop(bob.caller, card ?? "")).result?.status).toBe("stopped");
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
    expect((await tracked("PRJ-27", A)).status).toBe("started");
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
    expect((await tracked("PRJ-23", A)).status).toBe("started");
    expect((await timer("PRJ-23"))?.state).toBe("running");
    const hb = await body<{ stopped: string[]; stopAsked: string[] }>(await post("/timers/heartbeat", key, { sessions: [A] }));
    expect(hb).toMatchObject({ stopped: [], stopAsked: [] });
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

describe("an agent's timer starts and stops only once the user approves it on its card", () => {
  let cid: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  const A = "session-cid-a001";
  const B = "session-cid-b002";
  const timer = async (k: string) => (await cid.caller.timers.list()).find((t) => t.issueKey === k);
  const track = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/track", key, { project: "app", confirm: true, ...payload });
    expect(res.status).toBe(200);
    return body<Track>(res);
  };
  const statusOf = async (id: string) => body<Status>(await get(`/issue/write/${id}`, key));
  const reset = async () => {
    await q("DELETE FROM timers WHERE user_id = ?", cid.userId);
    await q("DELETE FROM agent_tracking WHERE user_id = ?", cid.userId);
    await q("DELETE FROM decisions WHERE user_id = ?", cid.userId);
  };

  beforeAll(async () => {
    cid = await signedIn("cid@x.it");
    for (const k of ["PRJ-41", "PRJ-42", "PRJ-43", "PRJ-44", "PRJ-45", "PRJ-46"]) await issue(cid.userId, cid.conn, k, { summary: `Work on ${k}` });
    key = (await cid.caller.agentKeys.create({ label: "inkledger app · http://localhost:3002", scopes: ["read", "work:write", "timer:write"] })).key;
  });

  it("an older app (no confirm) is told to update, and nothing starts", async () => {
    const res = await post("/timers/track", key, { project: "app", issueKey: "PRJ-41", session: A });
    expect(res.status).toBe(400);
    expect((await body<{ error: string }>(res)).error).toMatch(/Update the inkledger app/);
    expect(await timer("PRJ-41")).toBeUndefined();
  });

  it("asks once per session: the same start asked again is the same card, with the issue and from when", async () => {
    const from = new Date(Date.now() - 20 * 60_000);
    const r = await track({ issueKey: "PRJ-41", session: A, from: from.toISOString(), note: "Fix the login" });
    expect(r.status).toBe("pending");
    expect((await track({ issueKey: "PRJ-41", session: A, from: new Date().toISOString() })).requestId).toBe(r.requestId);
    const d = (await cid.caller.decisions.list()).filter((x) => x.kind === "agent-write");
    expect(d).toHaveLength(1);
    expect(d[0].payload).toMatchObject({ write: "timer-start", issueKey: "PRJ-41", from: from.toISOString(), note: "Fix the login", session: A, issueTitle: "Work on PRJ-41" });
    expect(await timer("PRJ-41")).toBeUndefined();
    // A moment the server can't read is refused at once.
    expect((await post("/timers/track", key, { project: "app", confirm: true, issueKey: "PRJ-42", session: A, from: "yesterday" })).status).toBe(400);
  });

  it("approved with nothing else running, it counts from when the work began, with the note", async () => {
    const r = await track({ issueKey: "PRJ-41", session: A });
    const d = await decisionOf(cid.caller, r.requestId ?? "");
    const from = String(d.payload.from);
    const s = await approveStart(cid.caller, d.id, { from });
    expect(s).toMatchObject({ status: "done", edited: false, result: { status: "started", from } });
    const t = await timer("PRJ-41");
    expect(t?.runningSince?.toISOString()).toBe(from);
    expect(t?.note).toBe("Fix the login");
    expect(t?.byAgent?.label).toBe("Claude Code · app");
    // The session follows it: a heartbeat keeps it live.
    expect((await body<{ timers: { issueKey: string }[] }>(await post("/timers/heartbeat", key, { sessions: [A] }))).timers.map((x) => x.issueKey)).toEqual(["PRJ-41"]);
  });

  it("a start from before another timer's pause is refused and stays open to choose again", async () => {
    await reset();
    // PRJ-43 ran until 10 minutes ago.
    await cid.caller.timers.start({ issueKey: "PRJ-43" });
    await q("UPDATE timers SET started_at = ? WHERE user_id = ? AND issue_key = 'PRJ-43'", Date.now() - 40 * 60_000, cid.userId);
    await cid.caller.timers.pause({ issueKey: "PRJ-43" });
    await q("UPDATE timers SET paused_at = ? WHERE user_id = ? AND issue_key = 'PRJ-43'", Date.now() - 10 * 60_000, cid.userId);
    const r = await track({ issueKey: "PRJ-42", session: A, from: new Date(Date.now() - 30 * 60_000).toISOString() });
    const d = await decisionOf(cid.caller, r.requestId ?? "");
    await expect(approveStart(cid.caller, d.id, { from: String(d.payload.from) })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await statusOf(d.id)).status).toBe("pending");
    expect(await timer("PRJ-42")).toBeUndefined();
    // Chosen again from after the pause: it starts there.
    const after = new Date(Date.now() - 5 * 60_000).toISOString();
    expect((await approveStart(cid.caller, d.id, { from: after })).result).toMatchObject({ status: "started", from: after });
  });

  /** An instant of today (it is midday). */
  const at = (h: number, m: number, s = 0) => new Date(2026, 5, 15, h, m, s).getTime();
  /** The user's own timer on k, running since `since` (its open run too). */
  const runsSince = async (k: string, since: number, mode: "switch" | "alongside" = "alongside") => {
    await cid.caller.timers.start({ issueKey: k, mode });
    await backdate(k, since);
  };
  const backdate = async (k: string, since: number) => {
    await q("UPDATE timers SET started_at = ? WHERE user_id = ? AND issue_key = ?", since, cid.userId, k);
    await q("UPDATE timer_runs SET started_at = ? WHERE user_id = ? AND issue_key = ? AND ended_at IS NULL", since, cid.userId, k);
  };
  const logged = (k: string, from: number, to: number) =>
    q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, started, time_spent_seconds, comment, synced_at) VALUES (?, ?, ?, ?, ?, ?, '', 1)", cid.userId, cid.conn, k, `local-${k}-${from}`, from, (to - from) / 1000);
  /** The card asked for PRJ-44 from `from`, answered with `mode`. */
  const asksFrom = async (from: number) => decisionOf(cid.caller, (await track({ issueKey: "PRJ-44", session: A, from: new Date(from).toISOString() })).requestId ?? "");
  const answered = (id: string, from: number, mode: "switch" | "alongside" = "switch") => approveStart(cid.caller, id, { from: new Date(from).toISOString(), mode });
  /** The runs of a timer not logged yet, oldest first, in minutes of the day. */
  const runs = async (k: string) =>
    (await q<{ started_at: number; ended_at: number | null }>("SELECT started_at, ended_at FROM timer_runs WHERE user_id = ? AND issue_key = ? AND logged_at IS NULL ORDER BY started_at", cid.userId, k)).map((r) => [Number(r.started_at), r.ended_at === null ? null : Number(r.ended_at)]);
  const toLog = async (k: string) =>
    (await q<{ payload: string }>("SELECT payload FROM decisions WHERE user_id = ? AND kind = 'timer-log' AND state = 'open'", cid.userId)).map((d) => JSON.parse(d.payload) as { issueKey: string; end: string; seconds: number }).find((p) => p.issueKey === k);
  /** Everything a start writes, to compare before and after a refusal. */
  const written = async () => ({
    timers: await q("SELECT * FROM timers WHERE user_id = ? ORDER BY id", cid.userId),
    runs: await q("SELECT * FROM timer_runs WHERE user_id = ? ORDER BY id", cid.userId),
    following: await q("SELECT * FROM agent_tracking WHERE user_id = ? ORDER BY issue_key", cid.userId),
    toLog: await q("SELECT id, payload FROM decisions WHERE user_id = ? AND kind = 'timer-log' ORDER BY id", cid.userId),
  });
  /** Refused with `says`, nothing written, the card still open; then answered from now, it starts. */
  const refused = async (id: string, from: number, says: RegExp, code: "CONFLICT" | "BAD_REQUEST" = "CONFLICT") => {
    const before = await written();
    await expect(answered(id, from)).rejects.toMatchObject({ code, message: expect.stringMatching(says) });
    expect(await written()).toEqual(before);
    expect((await statusOf(id)).status).toBe("pending");
    expect((await approveStart(cid.caller, id, { mode: "switch" })).result).toMatchObject({ status: "started" });
  };

  describe("with another timer running, Switch hands over at the start proposed", () => {
    beforeEach(async () => {
      await reset();
      await q("DELETE FROM timer_runs WHERE user_id = ?", cid.userId);
      await q("DELETE FROM worklogs WHERE user_id = ?", cid.userId);
      await q("DELETE FROM todo_sessions WHERE user_id = ?", cid.userId);
    });

    it("the other ends there and the new one starts there, time logged earlier in its stretch or not", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await logged("PRJ-46", at(10, 34), at(10, 53));
      const d = await asksFrom(at(11, 18));
      const s = await answered(d.id, at(11, 18));
      const from = new Date(at(11, 18)).toISOString();
      expect(s).toMatchObject({ status: "done", edited: false, result: { status: "started", from } });
      expect((await timer("PRJ-44"))?.runningSince?.toISOString()).toBe(from);
      expect(await timer("PRJ-43")).toMatchObject({ state: "paused", elapsedSeconds: 138 * 60, pausedAt: new Date(from) });
      expect(await runs("PRJ-43")).toEqual([[at(9, 0), at(11, 18)]]);
      expect(await toLog("PRJ-43")).toMatchObject({ end: from, seconds: 138 * 60 });
      // The lease is counted from the answer, never from the start.
      expect((await timer("PRJ-44"))?.byAgent?.live).toBe(true);
    });

    it("a resumed timer keeps what it counted before; from before it was resumed is refused", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await cid.caller.timers.pause({ issueKey: "PRJ-43" });
      await q("UPDATE timers SET accumulated_seconds = 1800, paused_at = ? WHERE user_id = ? AND issue_key = 'PRJ-43'", at(9, 30), cid.userId);
      await q("UPDATE timer_runs SET ended_at = ? WHERE user_id = ? AND issue_key = 'PRJ-43'", at(9, 30), cid.userId);
      await runsSince("PRJ-43", at(11, 0));
      const d = await asksFrom(at(10, 0));
      await refused(d.id, at(10, 0), /11:00/);
      await cid.caller.timers.discard({ issueKey: "PRJ-44" });
      await q("DELETE FROM decisions WHERE user_id = ?", cid.userId);
      await runsSince("PRJ-43", at(11, 0));
      await q("UPDATE timers SET accumulated_seconds = 1800 WHERE user_id = ? AND issue_key = 'PRJ-43'", cid.userId);
      await answered((await asksFrom(at(11, 20))).id, at(11, 20));
      expect((await timer("PRJ-43"))?.elapsedSeconds).toBe(50 * 60);
      expect((await runs("PRJ-43")).at(-1)).toEqual([at(11, 0), at(11, 20)]);
    });

    it("after a trim the stretch began at the trim: before it is refused, after it hands over", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await cid.caller.timers.trim({ issueKey: "PRJ-43", seconds: 3600 });
      // Trimmed at 11:30, for the hour before.
      await backdate("PRJ-43", at(11, 30));
      await q("UPDATE timers SET accumulated_seconds = 5400 WHERE user_id = ? AND issue_key = 'PRJ-43'", cid.userId);
      const d = await asksFrom(at(11, 0));
      const before = await written();
      await expect(answered(d.id, at(11, 0))).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await written()).toEqual(before);
      await answered(d.id, at(11, 40));
      expect((await timer("PRJ-43"))?.elapsedSeconds).toBe(5400 + 600);
    });

    it("after a partial log the stretch began at the log: before it is refused, after it hands over", async () => {
      await runsSince("PRJ-43", at(9, 0));
      const { claimTimerSeconds } = await import("../routers/timers");
      await claimTimerSeconds(cid.userId, "PRJ-43", 2 * 3600, cid.conn, new Date(at(11, 0)));
      const d = await asksFrom(at(10, 30));
      const before = await written();
      await expect(answered(d.id, at(10, 30))).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await written()).toEqual(before);
      await answered(d.id, at(11, 18));
      expect((await timer("PRJ-43"))?.elapsedSeconds).toBe(18 * 60);
      expect(await runs("PRJ-43")).toEqual([[at(11, 0), at(11, 18)]]);
    });

    it("two timers side by side end together; from before the later one's start is refused", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await runsSince("PRJ-45", at(10, 30));
      const d = await asksFrom(at(10, 0));
      const before = await written();
      await expect(answered(d.id, at(10, 0))).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/10:30/) });
      expect(await written()).toEqual(before);
      expect((await statusOf(d.id)).status).toBe("pending");
      await answered(d.id, at(11, 18));
      expect((await timer("PRJ-43"))?.elapsedSeconds).toBe(138 * 60);
      expect((await timer("PRJ-45"))?.elapsedSeconds).toBe(48 * 60);
      expect((await cid.caller.timers.list()).filter((t) => t.state === "running").map((t) => t.issueKey)).toEqual(["PRJ-44"]);
    });

    it("holes cut in the other: one before the start stays, one across it ends there, one after it takes nothing", async () => {
      const cut = async (...holes: [number, number][]) =>
        cid.caller.timers.setCuts({
          issueKey: "PRJ-43",
          epoch: (await timer("PRJ-43"))?.epoch ?? 0,
          cuts: holes.map(([from, to]) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })),
        });
      await runsSince("PRJ-43", at(9, 0));
      await cut([at(10, 0), at(10, 30)], [at(11, 10), at(11, 25)], [at(11, 30), at(11, 45)]);
      await answered((await asksFrom(at(11, 18))).id, at(11, 18));
      const left = await timer("PRJ-43");
      expect(left).toMatchObject({ state: "paused", elapsedSeconds: 100 * 60 });
      expect(left?.cuts.map((c) => [c.from.getTime(), c.to.getTime()])).toEqual([[at(10, 0), at(10, 30)], [at(11, 10), at(11, 18)]]);
      expect(await toLog("PRJ-43")).toMatchObject({ seconds: 100 * 60 });
    });

    it("refused where the holes would leave the other nothing: it stays, with its holes", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await cid.caller.timers.setCuts({ issueKey: "PRJ-43", epoch: (await timer("PRJ-43"))?.epoch ?? 0, cuts: [{ from: new Date(at(9, 0)).toISOString(), to: new Date(at(11, 0)).toISOString() }] });
      const d = await asksFrom(at(10, 30));
      const before = await written();
      await expect(answered(d.id, at(10, 30))).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/PRJ-43/) });
      expect(await written()).toEqual(before);
      expect((await timer("PRJ-43"))?.cuts).toHaveLength(1);
    });

    it("Parallel starts now, whatever was proposed, and the other runs on", async () => {
      await runsSince("PRJ-43", at(9, 0));
      const s = await answered((await asksFrom(at(11, 18))).id, at(11, 18), "alongside");
      expect(Math.abs(new Date(String(s.result?.from)).getTime() - Date.now())).toBeLessThan(60_000);
      expect(await timer("PRJ-43")).toMatchObject({ state: "running", runningSince: new Date(at(9, 0)) });
    });

    it("a TODO opened on the other timer after the start closes with no length; one opened before ends there", async () => {
      const todo = await cid.caller.todos.add({ text: "check the totals", issueKey: "PRJ-43", connectionId: cid.conn });
      for (const [opened, ends] of [[at(11, 30), at(11, 30)], [at(10, 0), at(11, 18)]]) {
        await reset();
        await q("DELETE FROM todo_sessions WHERE user_id = ?", cid.userId);
        await runsSince("PRJ-43", at(9, 0));
        await cid.caller.todos.startWork({ id: todo.id });
        await q("UPDATE todo_sessions SET started_at = ? WHERE user_id = ?", opened, cid.userId);
        await answered((await asksFrom(at(11, 18))).id, at(11, 18));
        const [s] = await q<{ started_at: number; ended_at: number }>("SELECT started_at, ended_at FROM todo_sessions WHERE user_id = ?", cid.userId);
        expect([Number(s.started_at), Number(s.ended_at)]).toEqual([opened, ends]);
      }
    });

    it("what was measured on the other timer is cut at the start", async () => {
      await runsSince("PRJ-43", at(9, 0));
      const measured = (seq: number, from: number, to: number) =>
        q("INSERT INTO agent_activity (user_id, connection_id, issue_key, session_hash, instance, seq, part, started_at, ended_at, bucket, created_at) VALUES (?, ?, 'PRJ-43', 'h', 'i', ?, 0, ?, ?, 'following', 1)", cid.userId, cid.conn, seq, from, to);
      await measured(1, at(11, 0), at(11, 30));
      await measured(2, at(11, 40), at(11, 50));
      await answered((await asksFrom(at(11, 18))).id, at(11, 18));
      const kept = await q<{ started_at: number; ended_at: number }>("SELECT started_at, ended_at FROM agent_activity WHERE user_id = ? AND issue_key = 'PRJ-43'", cid.userId);
      expect(kept.map((r) => [Number(r.started_at), Number(r.ended_at)])).toEqual([[at(11, 0), at(11, 18)]]);
    });

    it("refused: it would leave nothing of a timer that ran for over a minute (which would then be deleted)", async () => {
      await runsSince("PRJ-43", at(11, 18));
      await refused((await asksFrom(at(11, 18, 10))).id, at(11, 18, 10), /PRJ-43/);
    });

    it("refused: over time logged since", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await logged("PRJ-46", at(11, 30), at(11, 40));
      await refused((await asksFrom(at(11, 18))).id, at(11, 18), /PRJ-46/);
    });

    it("refused: in the future (a clock some seconds ahead is now)", async () => {
      await runsSince("PRJ-43", at(9, 0));
      const d = await asksFrom(at(11, 18));
      await refused(d.id, Date.now() + 10 * 60_000, /future/, "BAD_REQUEST");
      await reset();
      await runsSince("PRJ-43", at(9, 0));
      expect((await answered((await asksFrom(at(11, 18))).id, Date.now() + 5000)).result).toMatchObject({ status: "started" });
    });

    it("refused: on another day", async () => {
      await runsSince("PRJ-43", at(9, 0) - 86_400_000);
      await refused((await asksFrom(at(11, 18))).id, at(23, 0) - 86_400_000, /today/, "BAD_REQUEST");
    });

    it("the user's own Play from an earlier moment is still refused while another runs", async () => {
      await runsSince("PRJ-43", at(9, 0));
      await expect(cid.caller.timers.start({ issueKey: "PRJ-44", from: new Date(at(11, 18)).toISOString() })).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await timer("PRJ-43"))?.state).toBe("running");
    });
  });

  it("rejected, nothing starts and the agent reads rejected", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-45", session: A });
    const d = await decisionOf(cid.caller, r.requestId ?? "");
    await cid.caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision });
    expect((await statusOf(d.id)).status).toBe("rejected");
    expect(await timer("PRJ-45")).toBeUndefined();
  });

  it("the issue's timer started or paused by the user meanwhile: followed, never taken nor resumed", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-45", session: A });
    await cid.caller.timers.start({ issueKey: "PRJ-45" });
    expect((await approveStart(cid.caller, r.requestId ?? "")).result?.status).toBe("following");
    expect((await timer("PRJ-45"))?.byAgent).toBeNull();
    await reset();
    const r2 = await track({ issueKey: "PRJ-46", session: A });
    await cid.caller.timers.start({ issueKey: "PRJ-46" });
    await cid.caller.timers.pause({ issueKey: "PRJ-46" });
    expect((await approveStart(cid.caller, r2.requestId ?? "")).result?.status).toBe("paused");
    expect((await timer("PRJ-46"))?.state).toBe("paused");
  });

  it("an orphaned agent timer is taken back without a card, beside another running, which runs on", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-41", session: A });
    await approveStart(cid.caller, r.requestId ?? "");
    await cid.caller.timers.start({ issueKey: "PRJ-43", mode: "alongside" });
    // Session A went quiet: its lease ran out. A new session (after /clear) takes it back at once.
    await q("UPDATE timers SET lease_until = ? WHERE user_id = ? AND issue_key = 'PRJ-41'", Date.now() - 1000, cid.userId);
    expect((await track({ issueKey: "PRJ-41", session: B })).status).toBe("running");
    expect((await timer("PRJ-41"))?.byAgent?.live).toBe(true);
    expect((await timer("PRJ-43"))?.state).toBe("running");
    expect((await cid.caller.decisions.list()).filter((d) => d.kind === "agent-write" && d.state === "open")).toHaveLength(0);
  });

  it("a stop runs on until approved, and ends when it was asked; a start still open is withdrawn", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-41", session: A });
    await approveStart(cid.caller, r.requestId ?? "");
    await q("UPDATE timers SET started_at = ? WHERE user_id = ? AND issue_key = 'PRJ-41'", Date.now() - 3_600_000, cid.userId);
    const open = await track({ issueKey: "PRJ-42", session: A });
    const s = await body<{ pending: { issueKey: string; requestId: string }[] }>(await post("/timers/release", key, { session: A, stop: true, confirm: true }));
    expect(s.pending.map((p) => p.issueKey)).toEqual(["PRJ-41"]);
    expect((await statusOf(open.requestId ?? "")).status).toBe("withdrawn");
    expect((await timer("PRJ-41"))?.state).toBe("running");
    // Approved 20 minutes after it was asked: the wait never counts.
    const asked = Date.now() - 20 * 60_000;
    await q("UPDATE decisions SET created_at = ? WHERE id = ?", asked, s.pending[0].requestId);
    const done = await approveStop(cid.caller, s.pending[0].requestId);
    expect(done.result?.status).toBe("stopped");
    expect(Math.abs(new Date(String(done.result?.end)).getTime() - asked)).toBeLessThan(1000);
    expect((await timer("PRJ-41"))?.state).toBe("paused");
    expect(Math.abs((done.result?.seconds as number) - 40 * 60)).toBeLessThanOrEqual(60);
  });

  it("a stop whose key was revoked since is still the user's to approve", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-41", session: A });
    await approveStart(cid.caller, r.requestId ?? "");
    const s = await body<{ pending: { requestId: string }[] }>(await post("/timers/release", key, { session: A, stop: true, confirm: true }));
    await q("UPDATE agent_keys SET revoked_at = ? WHERE user_id = ?", Date.now(), cid.userId);
    try {
      expect((await cid.caller.decisions.list()).find((d) => d.id === s.pending[0].requestId)?.state).toBe("open");
      expect((await approveStop(cid.caller, s.pending[0].requestId)).result?.status).toBe("stopped");
    } finally {
      await q("UPDATE agent_keys SET revoked_at = NULL WHERE user_id = ?", cid.userId);
    }
  });

  it("a session's stop rejected on a closed issue: the server never asks it again", async () => {
    await reset();
    const r = await track({ issueKey: "PRJ-46", session: A });
    await approveStart(cid.caller, r.requestId ?? "");
    await cid.caller.work.savePlan({ issueKey: "PRJ-46", text: "# Plan\nx" });
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-46'", cid.userId);
    const s = await body<{ pending: { requestId: string }[] }>(await post("/timers/release", key, { session: A, stop: true, confirm: true }));
    await cid.caller.work.saveResolution({ issueKey: "PRJ-46", commits: [{ hash: "abcdef9", repo: "app", date: "2026-12-16", subject: "fix" }] });
    const d = await decisionOf(cid.caller, s.pending[0].requestId);
    await cid.caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision });
    expect((await timer("PRJ-46"))?.state).toBe("running");
    expect((await body<{ stopAsked: string[] }>(await post("/timers/heartbeat", key, { sessions: [A] }))).stopAsked).toEqual([]);
    expect(await stopAsked(cid.userId, "PRJ-46")).toBeUndefined();
  });
});

describe("a session following the user's own timer: its stop is asked too, never left to run unnoticed", () => {
  let dee: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  const A = "session-dee-a001";
  const B = "session-dee-b002";
  const timer = async (k: string) => (await dee.caller.timers.list()).find((t) => t.issueKey === k);
  const rows = async (k: string) => (await q<{ session_id: string }>("SELECT session_id FROM agent_tracking WHERE user_id = ? AND issue_key = ? ORDER BY session_id", dee.userId, k)).map((r) => r.session_id);
  const track = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/track", key, { project: "app", confirm: true, ...payload });
    expect(res.status).toBe(200);
    return body<Track & { noteSaved?: boolean }>(res);
  };
  const statusOf = async (id: string) => body<Status>(await get(`/issue/write/${id}`, key));
  const reject = async (id: string) => {
    const d = await decisionOf(dee.caller, id);
    return dee.caller.decisions.rejectAgentWrite({ id, revision: d.revision });
  };
  /** The user's own timer on k, followed by session A, then the work done on it (resolution with commits, closed). */
  const followedThenDone = async (k: string) => {
    await dee.caller.timers.start({ issueKey: k, mode: "alongside" });
    expect((await track({ issueKey: k, session: A })).status).toBe("following");
    await dee.caller.work.savePlan({ issueKey: k, text: "# Plan\nFix it" });
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = ?", dee.userId, k);
    expect((await post("/work/resolution", key, { issueKey: k, commits: [{ hash: "abcdef9", repo: "app", date: "2026-12-17", subject: "fix" }] })).status).toBe(200);
    await post("/timers/heartbeat", key, { sessions: [A] });
  };

  beforeAll(async () => {
    dee = await signedIn("dee@x.it");
    for (const k of ["PRJ-61", "PRJ-62", "PRJ-63", "PRJ-64", "PRJ-65", "PRJ-66"]) await issue(dee.userId, dee.conn, k, { summary: `Work on ${k}` });
    key = (await dee.caller.agentKeys.create({ label: "inkledger app · http://localhost:3004", scopes: ["read", "work:write", "timer:write"] })).key;
  });

  it("the work done, the user is asked to stop their own timer; Let it go keeps it running, unfollowed, asked once", async () => {
    await followedThenDone("PRJ-61");
    const card = await stopAsked(dee.userId, "PRJ-61");
    expect(card).toBeDefined();
    expect((await decisionOf(dee.caller, card ?? "")).payload).toMatchObject({ write: "timer-stop", issueKey: "PRJ-61", auto: true });
    expect((await timer("PRJ-61"))?.state).toBe("running");
    expect(await rows("PRJ-61")).toEqual([A]);
    expect((await reject(card ?? "")).status).toBe("rejected");
    expect((await timer("PRJ-61"))?.state).toBe("running");
    expect((await timer("PRJ-61"))?.byAgent).toBeNull();
    expect(await rows("PRJ-61")).toEqual([]);
    // Never asked again for it.
    await post("/timers/heartbeat", key, { sessions: [A] });
    expect(await stopAsked(dee.userId, "PRJ-61")).toBeUndefined();
  });

  it("Stop approved on it ends the user's timer when it was asked, and asks to log its time", async () => {
    await followedThenDone("PRJ-62");
    const card = await stopAsked(dee.userId, "PRJ-62");
    expect((await approveStop(dee.caller, card ?? "")).result).toMatchObject({ status: "stopped" });
    expect((await timer("PRJ-62"))?.state).toBe("paused");
    expect(await rows("PRJ-62")).toEqual([]);
    const asked = await q<{ n: number }>("SELECT count(*)::int AS n FROM decisions WHERE user_id = ? AND kind = 'timer-log' AND state = 'open' AND payload LIKE '%PRJ-62%'", dee.userId);
    expect(asked[0].n).toBe(1);
  });

  it("the user's timer paused when the work is done: nothing to ask, the session lets it go", async () => {
    await dee.caller.timers.start({ issueKey: "PRJ-63", mode: "alongside" });
    expect((await track({ issueKey: "PRJ-63", session: A })).status).toBe("following");
    await dee.caller.timers.pause({ issueKey: "PRJ-63" });
    await dee.caller.work.savePlan({ issueKey: "PRJ-63", text: "# Plan\nx" });
    await q("UPDATE issues SET category = 'done' WHERE user_id = ? AND key = 'PRJ-63'", dee.userId);
    await post("/work/resolution", key, { issueKey: "PRJ-63", commits: [{ hash: "abcdef8", repo: "app", date: "2026-12-17", subject: "fix" }] });
    await post("/timers/heartbeat", key, { sessions: [A] });
    expect(await stopAsked(dee.userId, "PRJ-63")).toBeUndefined();
    expect(await rows("PRJ-63")).toEqual([]);
  });

  it("stop_tracking on the user's timer it follows asks too: rejected lets it go, approved stops it", async () => {
    await dee.caller.timers.start({ issueKey: "PRJ-64", mode: "alongside" });
    expect((await track({ issueKey: "PRJ-64", session: A })).status).toBe("following");
    const r = await body<{ released: string[]; pending: { issueKey: string; requestId: string }[] }>(await post("/timers/release", key, { session: A, issueKey: "PRJ-64", stop: true, confirm: true }));
    expect(r).toMatchObject({ released: [], pending: [{ issueKey: "PRJ-64" }] });
    expect((await timer("PRJ-64"))?.state).toBe("running");
    expect((await reject(r.pending[0].requestId)).status).toBe("rejected");
    expect((await statusOf(r.pending[0].requestId)).status).toBe("rejected");
    expect((await timer("PRJ-64"))?.state).toBe("running");
    expect(await rows("PRJ-64")).toEqual([]);
    // Followed again, stopped again: approved this time.
    await track({ issueKey: "PRJ-64", session: A });
    const again = await body<{ pending: { requestId: string }[] }>(await post("/timers/release", key, { session: A, issueKey: "PRJ-64", stop: true, confirm: true }));
    expect((await approveStop(dee.caller, again.pending[0].requestId)).result).toMatchObject({ status: "stopped" });
    expect((await timer("PRJ-64"))?.state).toBe("paused");
  });

  it("another active session still following it: the stop only lets this one go, no card", async () => {
    await dee.caller.timers.start({ issueKey: "PRJ-65", mode: "alongside" });
    await track({ issueKey: "PRJ-65", session: A });
    await track({ issueKey: "PRJ-65", session: B });
    const r = await body<{ released: string[]; pending: unknown[] }>(await post("/timers/release", key, { session: A, issueKey: "PRJ-65", stop: true, confirm: true }));
    expect(r).toMatchObject({ released: ["PRJ-65"], pending: [] });
    expect(await rows("PRJ-65")).toEqual([B]);
    expect((await timer("PRJ-65"))?.state).toBe("running");
  });

  it("says whether its note became the timer's: only when the timer had none", async () => {
    await dee.caller.timers.start({ issueKey: "PRJ-66", mode: "alongside" });
    expect(await track({ issueKey: "PRJ-66", session: A, note: "Correggo il login" })).toMatchObject({ status: "following", noteSaved: true });
    expect((await timer("PRJ-66"))?.note).toBe("Correggo il login");
    expect(await track({ issueKey: "PRJ-66", session: B, note: "Altro" })).toMatchObject({ status: "following", noteSaved: false });
    expect((await timer("PRJ-66"))?.note).toBe("Correggo il login");
    expect((await track({ issueKey: "PRJ-66", session: B })).noteSaved).toBeUndefined();
  });
});

describe("one session hash, one lease rule, one timer lock", () => {
  it("an agent's device and its activity rows hash the session the same way; the lease and lock are the timer router's", async () => {
    const { agentDevice } = await import("./timers");
    const { sessionHash } = await import("./activity");
    const { leaseLive, withTimerLock, trackingOf } = await import("../routers/timers");
    expect(agentDevice(3, "session-0001")).toMatch(new RegExp(`3-${sessionHash("session-0001")}$`));
    const now = new Date(10_000);
    const t = { state: "running", ownerDevice: agentDevice(3, "session-0001"), leaseUntil: new Date(20_000) } as Parameters<typeof leaseLive>[0];
    expect(leaseLive(t, now)).toBe(true);
    expect(leaseLive({ ...t, leaseUntil: new Date(5_000) }, now)).toBe(false);
    expect(leaseLive({ ...t, state: "paused" }, now)).toBe(false);
    expect(typeof withTimerLock).toBe("function");
    expect(trackingOf({ userId: 1, connectionId: 2, issueKey: "PRJ-1" })).toBeDefined();
  });
});
