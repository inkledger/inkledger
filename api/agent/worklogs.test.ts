// A coding agent reading the user's time (list_worklogs) and asking to log time (log_work) through
// the agent API: days with hours, worklogs, timers and gaps; the request held for the user's approval.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
let jiraSeq = 0;
const jiraWorklogs: { id: string; started: string; timeSpentSeconds: number; created: string; author: { accountId: string } }[] = [];
const teamWorklogs = [
  { id: "t1", started: "2025-03-04T09:00:00.000+0100", timeSpentSeconds: 3600, author: { accountId: "acc-bob", displayName: "Bob Bianchi" } },
  { id: "t2", started: "2024-12-31T09:00:00.000+0100", timeSpentSeconds: 60, author: { accountId: "acc-bob", displayName: "Bob Bianchi" } },
  { id: "t3", started: "2026-12-31T23:30:00.000+0100", timeSpentSeconds: 1800, author: { accountId: "acc-bob", displayName: "Bob Bianchi" } },
  { id: "t4", started: "2025-03-04T10:00:00.000+0100", timeSpentSeconds: 900, author: { accountId: "acc-eve", displayName: "Eve Verdi" } },
];
const jiraPosts: { key: string; started: string; timeSpentSeconds: number }[] = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  // Jira's worklogs (log_work approved): created, then listed as it keeps them.
  const wl = /\/issue\/(PRJ-\d+)\/worklog/.exec(url);
  // Everyone's time on an issue (list_issue_worklogs), over two pages.
  if (wl && wl[1] === "PRJ-70") {
    const all = teamWorklogs.map((w) => ({ ...w, created: w.started, updated: w.started }));
    const from = Number(new URL(url).searchParams.get("startAt") ?? 0);
    return json({ startAt: from, maxResults: 2, total: all.length, worklogs: all.slice(from, from + 2) });
  }
  if (wl && wl[1] === "PRJ-71") return new Response(JSON.stringify({ errorMessages: ["down"] }), { status: 404 });
  if (wl) {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST") {
      const b = JSON.parse(String(init?.body)) as { started: string; timeSpentSeconds: number; comment?: unknown };
      const w = { id: `wl-${++jiraSeq}`, started: b.started, timeSpentSeconds: b.timeSpentSeconds, created: new Date().toISOString(), author: { accountId: `acc-${auth}` } };
      jiraWorklogs.push(w);
      jiraPosts.push({ key: wl[1], ...b });
      return json({ ...w, updated: w.created });
    }
    return json({ startAt: 0, maxResults: 5000, total: jiraWorklogs.length, worklogs: jiraWorklogs.map((w) => ({ ...w, updated: w.created })) });
  }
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


type Day = {
  day: string;
  expectedSeconds: number;
  loggedSeconds: number;
  unloggedSeconds: number;
  gaps: { start: string; end: string; seconds: number }[];
  worklogs: { issueKey: string; summary: string | null; start: string; end: string; seconds: number; comment: string }[];
  timers: { issueKey: string; state: string }[];
};
type Days = { from: string; to: string; days: Day[]; totals: { loggedSeconds: number; unloggedSeconds: number } };

/** A Monday well in the past, under the default hours (9:00–18:00, lunch 13–14). */
const MONDAY = "2026-11-02";
const at = (clock: string, day = MONDAY) => new Date(`${day}T${clock}:00`).getTime();

describe("a coding agent reading the user's time", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let readKey = "";

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ann = await signedIn("ann@x.it");
    await issue(ann.userId, ann.conn, "PRJ-1", { summary: "Checkout" });
    await issue(ann.userId, ann.conn, "PRJ-2", { summary: "Invoices" });
    readKey = (await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000", scopes: ["read"] })).key;
    const log = (key: string, from: string, seconds: number, comment: string) =>
      q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ann.userId, ann.conn, key, `w-${key}-${from}`, seconds, at(from), comment, Date.now());
    await log("PRJ-1", "09:00", 7200, "Cart");
    await log("PRJ-2", "11:30", 5400, "Totals");
    await log("PRJ-1", "14:00", 3600, "Review");
  });

  it("a day: its worklogs with the issue's summary, expected and logged time, and the gaps between them (breaks left out)", async () => {
    const res = await get(`/worklogs?from=${MONDAY}`, readKey);
    expect(res.status).toBe(200);
    const out = await body<Days>(res);
    expect(out.from).toBe(MONDAY);
    expect(out.to).toBe(MONDAY);
    const [day] = out.days;
    expect(day.expectedSeconds).toBe(8 * 3600);
    expect(day.loggedSeconds).toBe(16200);
    expect(day.worklogs.map((w) => [w.issueKey, w.summary, w.start, w.end, w.comment])).toEqual([
      ["PRJ-1", "Checkout", "09:00", "11:00", "Cart"],
      ["PRJ-2", "Invoices", "11:30", "13:00", "Totals"],
      ["PRJ-1", "Checkout", "14:00", "15:00", "Review"],
    ]);
    expect(day.gaps).toEqual([
      { start: "11:00", end: "11:30", seconds: 1800 },
      { start: "15:00", end: "18:00", seconds: 10800 },
    ]);
    expect(day.unloggedSeconds).toBe(12600);
  });

  it("filtered by issue: only its worklogs listed, the gaps still against all of the day's time", async () => {
    const out = await body<Days>(await get(`/worklogs?from=${MONDAY}&to=${MONDAY}&issueKey=PRJ-2`, readKey));
    expect(out.days[0].worklogs.map((w) => w.issueKey)).toEqual(["PRJ-2"]);
    expect(out.days[0].unloggedSeconds).toBe(12600);
  });

  it("a range: one entry per day, the weekend with nothing expected and no gaps", async () => {
    const out = await body<Days>(await get(`/worklogs?from=2026-10-31&to=${MONDAY}`, readKey));
    expect(out.days.map((d) => [d.day, d.expectedSeconds, d.gaps.length])).toEqual([
      ["2026-10-31", 0, 0],
      ["2026-11-01", 0, 0],
      [MONDAY, 8 * 3600, 2],
    ]);
    expect(out.totals.unloggedSeconds).toBe(12600);
  });

  it("today by default, with the timers' time on it", async () => {
    await ann.caller.timers.start({ issueKey: "PRJ-2", connectionId: ann.conn });
    const out = await body<Days>(await get("/worklogs", readKey));
    expect(out.days).toHaveLength(1);
    expect(out.days[0].timers.map((x) => [x.issueKey, x.state])).toEqual([["PRJ-2", "running"]]);
  });

  it("a timer across midnight counts on each day only for its part of that day", async () => {
    const { worklogDays } = await import("./worklogs");
    const now = new Date("2026-11-10T01:00:00");
    const timer = { issueKey: "PRJ-1", connectionId: ann.conn, state: "running", trackedFrom: new Date("2026-11-09T23:00:00").toISOString(), pausedAt: null, serverNow: now.toISOString(), elapsedSeconds: 7200, byAgent: null };
    const caller = { worklogs: { list: async () => [] }, timers: { list: async () => [timer] } } as unknown as Parameters<typeof worklogDays>[0];
    const out = await worklogDays(caller, ann.userId, { from: "2026-11-09", to: "2026-11-10" }, now);
    if ("error" in out) throw new Error(out.error);
    expect(out.days.map((d) => [d.day, d.timersSeconds, d.timers.map((x) => [x.start, x.seconds])])).toEqual([
      ["2026-11-09", 3600, [["23:00", 3600]]],
      ["2026-11-10", 3600, [["00:00", 3600]]],
    ]);
  });

  it("refuses a range backwards or too long, and a key that doesn't open", async () => {
    expect((await get(`/worklogs?from=${MONDAY}&to=2026-11-01`, readKey)).status).toBe(400);
    expect((await get("/worklogs?from=2026-01-01&to=2026-03-01", readKey)).status).toBe(400);
    expect((await get("/worklogs?from=yesterday", readKey)).status).toBe(400);
    expect((await get("/worklogs", "ikl_ag_" + "x".repeat(43))).status).toBe(401);
  });
});

type Asked = { requestId: string; status: string; write: string; issueKey: string; seconds?: number; overlaps?: { issueKey: string }[]; result?: { worklogId?: number; seconds?: number }; edited?: boolean; error?: string };

describe("a coding agent reading everyone's time on some issues", () => {
  type Read = { totalSeconds: number; complete: boolean; issues: { issueKey: string; status: string; error?: string; seconds?: number; onIssue?: number; worklogs: { day: string; seconds: number; author: string }[] }[] };
  let cat: Awaited<ReturnType<typeof signedIn>>;
  let key = "";

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    cat = await signedIn("cat@x.it");
    for (const k of ["PRJ-70", "PRJ-71"]) await issue(cat.userId, cat.conn, k);
    key = (await cat.caller.agentKeys.create({ label: "inkledger app", scopes: ["read"] })).key;
  });

  it("an author's worklogs between two days, both included, from every page the tracker has", async () => {
    const out = await body<Read>(await get("/worklogs/issues?issueKeys=PRJ-70&from=2025-01-01&to=2026-12-31&author=bianchi", key));
    expect(out).toMatchObject({ complete: true, totalSeconds: 5400, issues: [{ issueKey: "PRJ-70", status: "read", seconds: 5400, onIssue: 4 }] });
    expect(out.issues[0].worklogs.map((w) => [w.day, w.seconds, w.author])).toEqual([
      ["2025-03-04", 3600, "Bob Bianchi"],
      ["2026-12-31", 1800, "Bob Bianchi"],
    ]);
  });

  it("an issue that can't be read is named, and the total said to be short", async () => {
    const out = await body<Read>(await get("/worklogs/issues?issueKeys=PRJ-71,prj-70,PRJ-71", key));
    expect(out.issues.map((i) => [i.issueKey, i.status])).toEqual([["PRJ-71", "failed"], ["PRJ-70", "read"]]);
    expect(out.issues[0].error).toBeTruthy();
    expect(out).toMatchObject({ complete: false, totalSeconds: 6360 });
  });

  it("refuses no issue, too many, days backwards, and a key that doesn't open", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `PRJ-${i + 1}`).join(",");
    for (const q of ["", "?issueKeys=", `?issueKeys=${many}`, "?issueKeys=PRJ-70&from=2026-01-02&to=2026-01-01"]) expect((await get(`/worklogs/issues${q}`, key)).status).toBe(400);
    expect((await get("/worklogs/issues?issueKeys=PRJ-70", "nope")).status).toBe(401);
  });
});

describe("a coding agent asking to log time", () => {
  let bob: Awaited<ReturnType<typeof signedIn>>;
  let timeKey = "";
  let readKey = "";
  const revisionOf = async (id: string) => (await bob.caller.decisions.list()).find((d) => d.id === id)?.revision ?? -1;

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    bob = await signedIn("bob@x.it");
    await issue(bob.userId, bob.conn, "PRJ-7", { summary: "Exports" });
    timeKey = (await bob.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000", scopes: ["read", "timer:write"] })).key;
    readKey = (await bob.caller.agentKeys.create({ label: "inkledger app · http://127.0.0.1:3000", scopes: ["read", "work:write"] })).key;
    await q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, 'PRJ-7', 'w-b1', 3600, ?, '', ?)", bob.userId, bob.conn, at("09:00"), Date.now());
  });

  it("needs the time scope, and says how to allow it", async () => {
    const res = await post("/worklogs", readKey, { issueKey: "PRJ-7", start: `${MONDAY}T14:20`, end: `${MONDAY}T15:32` });
    expect(res.status).toBe(403);
    expect((await body<{ error: string }>(res)).error).toMatch(/Settings › Agent access › Link again, and allow tracking time/);
  });

  it("refuses at once what can't be logged: no end or duration, both, backwards, in the future, an issue out of reach", async () => {
    const ask = (b: Record<string, unknown>) => post("/worklogs", timeKey, { issueKey: "PRJ-7", ...b });
    expect((await ask({ start: `${MONDAY}T14:20` })).status).toBe(400);
    expect((await ask({ start: `${MONDAY}T14:20`, end: `${MONDAY}T15:00`, duration: "1h" })).status).toBe(400);
    expect((await ask({ start: `${MONDAY}T14:20`, end: `${MONDAY}T14:00` })).status).toBe(400);
    expect((await ask({ start: "yesterday", duration: "1h" })).status).toBe(400);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    expect((await ask({ start: later, duration: 1800 })).status).toBe(400);
    expect((await post("/worklogs", timeKey, { issueKey: "NOPE-1", start: `${MONDAY}T14:20`, duration: "1h" })).status).toBe(404);
  });

  it("holds the time for the user (overlaps named), logs it as they changed it through Log time, and says so", async () => {
    const res = await post("/worklogs", timeKey, { issueKey: "PRJ-7", connectionId: bob.conn, start: `${MONDAY}T09:30`, end: `${MONDAY}T10:42`, comment: "Piano e revisione" });
    expect(res.status).toBe(200);
    const asked = await body<Asked>(res);
    expect(asked).toMatchObject({ status: "pending", write: "worklog", issueKey: "PRJ-7", seconds: 4320 });
    expect(asked.overlaps?.map((o) => o.issueKey)).toEqual(["PRJ-7"]);
    // Asked again: the same request, never a second.
    const again = await body<Asked>(await post("/worklogs", timeKey, { issueKey: "PRJ-7", connectionId: bob.conn, start: `${MONDAY}T09:30`, end: `${MONDAY}T10:42`, comment: "Piano e revisione" }));
    expect(again.requestId).toBe(asked.requestId);
    // A change that can't be logged (in the future) is refused before anything is answered: the request stays open.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await expect(bob.caller.decisions.approveAgentWrite({ id: asked.requestId, revision: await revisionOf(asked.requestId), worklog: { started: future, seconds: 3600, comment: "x" } })).rejects.toThrow();
    expect((await body<Asked>(await get(`/issue/write/${asked.requestId}`, timeKey))).status).toBe("pending");
    // Moved after the 9:00 worklog and shortened on the card.
    const started = new Date(at("10:00")).toISOString();
    const done = await bob.caller.decisions.approveAgentWrite({ id: asked.requestId, revision: await revisionOf(asked.requestId), worklog: { started, seconds: 3600, comment: "Piano e revisione" } });
    expect(done).toMatchObject({ status: "done", write: "worklog", edited: true });
    expect(jiraPosts.at(-1)).toMatchObject({ key: "PRJ-7", timeSpentSeconds: 3600 });
    const [row] = await q<{ started: number; time_spent_seconds: number; comment: string }>("SELECT started, time_spent_seconds, comment FROM worklogs WHERE user_id = ? AND issue_key = 'PRJ-7' AND jira_worklog_id <> 'w-b1'", bob.userId);
    expect([Number(row.started), row.time_spent_seconds, row.comment]).toEqual([at("10:00"), 3600, "Piano e revisione"]);
    const status = await body<Asked>(await get(`/issue/write/${asked.requestId}`, timeKey));
    expect(status).toMatchObject({ status: "done", write: "worklog", edited: true, result: { seconds: 3600 } });
    // The agent reads it back among the day's worklogs.
    const day = await body<Days>(await get(`/worklogs?from=${MONDAY}&issueKey=PRJ-7`, timeKey));
    expect(day.days[0].worklogs.map((w) => [w.start, w.end])).toEqual([["09:00", "10:00"], ["10:00", "11:00"]]);
  });

  it("approved as asked: logged as asked; with the comment emptied on the card: logged without one", async () => {
    const asked = await body<Asked>(await post("/worklogs", timeKey, { issueKey: "PRJ-7", start: `${MONDAY}T12:00`, duration: "30m", comment: "Fix" }));
    const done = await bob.caller.decisions.approveAgentWrite({ id: asked.requestId, revision: await revisionOf(asked.requestId) });
    expect(done).toMatchObject({ status: "done", edited: false, result: { seconds: 1800 } });
    const second = await body<Asked>(await post("/worklogs", timeKey, { issueKey: "PRJ-7", start: `${MONDAY}T12:30`, duration: "15m", comment: "Docs" }));
    const emptied = await bob.caller.decisions.approveAgentWrite({ id: second.requestId, revision: await revisionOf(second.requestId), worklog: { started: new Date(at("12:30")).toISOString(), seconds: 900, comment: "" } });
    expect(emptied).toMatchObject({ status: "done", edited: true });
    const [row] = await q<{ comment: string }>("SELECT comment FROM worklogs WHERE user_id = ? AND started = ?", bob.userId, at("12:30"));
    expect(row.comment).toBe("");
  });

  it("approved as asked after its week was closed: refused, the request stays open", async () => {
    const asked = await body<Asked>(await post("/worklogs", timeKey, { issueKey: "PRJ-7", start: `${MONDAY}T15:00`, duration: "30m" }));
    const { startOfWeek, weekStartKey } = await import("@contracts/time");
    await q("INSERT INTO week_locks (user_id, week_start, closed_at) VALUES (?, ?, ?)", bob.userId, weekStartKey(startOfWeek(new Date(at("15:00")))), Date.now());
    await expect(bob.caller.decisions.approveAgentWrite({ id: asked.requestId, revision: await revisionOf(asked.requestId) })).rejects.toThrow();
    expect((await body<Asked>(await get(`/issue/write/${asked.requestId}`, timeKey))).status).toBe("pending");
    await q("DELETE FROM week_locks WHERE user_id = ?", bob.userId);
  });

  it("rejected, nothing is logged", async () => {
    const posted = jiraPosts.length;
    const asked = await body<Asked>(await post("/worklogs", timeKey, { issueKey: "PRJ-7", start: `${MONDAY}T16:00`, duration: "30m" }));
    const r = await bob.caller.decisions.rejectAgentWrite({ id: asked.requestId, revision: await revisionOf(asked.requestId) });
    expect(r).toMatchObject({ status: "rejected", write: "worklog" });
    expect(jiraPosts.length).toBe(posted);
  });
});
