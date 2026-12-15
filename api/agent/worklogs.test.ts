// A coding agent reading the user's time (list_worklogs) and asking to log time (log_work) through
// the agent API: days with hours, worklogs, timers and gaps; the request held for the user's approval.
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

  it("refuses a range backwards or too long, and a key that doesn't open", async () => {
    expect((await get(`/worklogs?from=${MONDAY}&to=2026-11-01`, readKey)).status).toBe(400);
    expect((await get("/worklogs?from=2026-01-01&to=2026-03-01", readKey)).status).toBe(400);
    expect((await get("/worklogs?from=yesterday", readKey)).status).toBe(400);
    expect((await get("/worklogs", "ikl_ag_" + "x".repeat(43))).status).toBe(401);
  });
});
