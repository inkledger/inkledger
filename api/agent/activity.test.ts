// How the time of an issue tracked from Claude Code splits between the user and Claude
// (docs/work/agent-activity.md): stretches the app measured, cut to the timer's runs, kept once.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PGlite as PGliteDb } from "@electric-sql/pglite";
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

const body = async <T>(res: Response) => (await res.json()) as T;

const post = (path: string, key: string, payload: unknown) =>
  app.request(`http://localhost/api/agent/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
const S1 = "session-one-0001";


type Beat = { activityOn?: boolean; testingApps?: string[]; acked?: { session: string; instance: string; upTo: number }[] };
const MIN = 60_000;
const IA = "aaaaaaaa11";
const IB = "bbbbbbbb22";

describe("my work vs. Claude's", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let bob: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  let T0 = 0;
  const beat = async (payload: Record<string, unknown>) => {
    const res = await post("/timers/heartbeat", key, { sessions: [S1], ...payload });
    expect(res.status).toBe(200);
    return body<Beat>(res);
  };
  const seg = (seq: number, from: number, to: number, bucket = "you") => ({ seq, from: T0 + from * MIN, to: T0 + to * MIN, bucket });
  const rows = (k: string) => q<{ started_at: string; ended_at: string; bucket: string; instance: string }>("SELECT started_at, ended_at, bucket, instance FROM agent_activity WHERE issue_key = ? ORDER BY started_at", k);
  const minutes = async (k: string) => (await rows(k)).reduce((n, r) => n + (Number(r.ended_at) - Number(r.started_at)) / MIN, 0);
  /** The issue's timer tracked by S1 since T0, its runs as given (minutes from T0; to: null while it runs). */
  const tracked = async (k: string, runs: { from: number; to: number | null }[]) => {
    // Asked, then approved on its card by the user, beside what runs.
    const r = await post("/timers/track", key, { issueKey: k, session: S1, project: "web", confirm: true });
    expect(r.status).toBe(200);
    const asked = await body<{ status: string; requestId?: string }>(r);
    if (asked.status === "pending") {
      const d = (await ann.caller.decisions.list()).find((x) => x.id === asked.requestId);
      const seenEpoch = Math.max(0, ...(await ann.caller.timers.list()).map((t) => t.epoch));
      await ann.caller.decisions.approveAgentWrite({ id: d!.id, revision: d!.revision, timer: { from: null, mode: "alongside", seenEpoch } });
    }
    await q("UPDATE agent_tracking SET started_at = ? WHERE issue_key = ?", T0, k);
    await q("DELETE FROM timer_runs WHERE issue_key = ?", k);
    for (const run of runs) await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, ?, ?, ?)", ann.userId, ann.conn, k, T0 + run.from * MIN, run.to === null ? null : T0 + run.to * MIN);
  };

  beforeAll(async () => {
    // The report reads whole local days: pin the wall clock to a midday so the hour before "now" never
    // straddles midnight (only Date is faked; the clock still runs, so durations stay real).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12, 0), shouldAdvanceTime: true });
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ann = await signedIn("ann@x.it");
    bob = await signedIn("bob@x.it");
    for (const k of ["PRJ-1", "PRJ-2", "PRJ-3", "PRJ-4", "PRJ-5", "PRJ-6"]) await issue(ann.userId, ann.conn, k);
    key = (await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000", scopes: ["read", "work:write", "timer:write"] })).key;
    T0 = Date.now() - 60 * MIN;
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("keeps nothing until the user turns it on, and says so", async () => {
    await tracked("PRJ-1", [{ from: 0, to: null }]);
    const r = await beat({ activity: [{ session: S1, instance: IA, segments: [seg(0, 0, 5)] }] });
    expect(r.activityOn).toBe(false);
    expect(r.acked).toEqual([{ session: S1, instance: IA, upTo: 0 }]);
    expect(await rows("PRJ-1")).toEqual([]);
    await ann.caller.agentActivity.setOn({ on: true });
    expect((await ann.caller.agentActivity.settings()).on).toBe(true);
  });

  it("keeps a stretch once, however often it comes (and two heartbeats at once)", async () => {
    const payload = { activity: [{ session: S1, instance: IA, segments: [seg(1, 5, 10, "waiting"), seg(2, 10, 12, "following")] }] };
    const r = await beat(payload);
    expect(r.activityOn).toBe(true);
    await beat(payload);
    await Promise.all([beat(payload), beat(payload)]);
    expect(await minutes("PRJ-1")).toBe(7);
    expect((await rows("PRJ-1")).map((x) => x.bucket)).toEqual(["waiting", "following"]);
  });

  it("goes only to the runs of the timer at the stretch's own time (paused in between, started after)", async () => {
    await tracked("PRJ-2", [{ from: 0, to: 10 }, { from: 20, to: null }]);
    await beat({ activity: [{ session: S1, instance: IA, segments: [seg(3, 12, 25, "you")] }] });
    // PRJ-2 ran 0→10 and from 20 on: 20→25; PRJ-1 (running all along) the whole 13 minutes.
    expect(await minutes("PRJ-2")).toBe(5);
    expect(await minutes("PRJ-1")).toBe(20);
  });

  it("never counts twice what another process of the same session measured", async () => {
    await beat({ activity: [{ session: S1, instance: IB, segments: [seg(0, 22, 28, "idle")] }] });
    const two = (await rows("PRJ-2")).filter((r) => r.instance === IB);
    expect(two.map((r) => [(Number(r.started_at) - T0) / MIN, (Number(r.ended_at) - T0) / MIN])).toEqual([[25, 28]]);
  });

  it("drops stretches too old or ahead of the clock, and a bad payload leaves the heartbeat working", async () => {
    const old = Date.now() - 50 * 3_600_000;
    await beat({ activity: [{ session: S1, instance: IA, segments: [{ seq: 9, from: old, to: old + MIN, bucket: "you" }, { seq: 10, from: Date.now() + 10 * MIN, to: Date.now() + 11 * MIN, bucket: "you" }] }] });
    expect(await minutes("PRJ-3")).toBe(0);
    const before = await minutes("PRJ-1");
    const res = await post("/timers/heartbeat", key, { sessions: [S1], activity: [{ session: S1, instance: "NOT HEX", segments: [] }] });
    expect(res.status).toBe(200);
    const b = await body<Beat & { timers: unknown[] }>(res);
    expect(b.timers.length).toBeGreaterThan(0);
    expect(b.acked).toEqual([]);
    expect(await minutes("PRJ-1")).toBe(before);
  });

  it("shows on the timer: per bucket, and what no session measured (never below zero)", async () => {
    const t = (await ann.caller.timers.list()).find((x) => x.issueKey === "PRJ-2");
    expect(t?.agentSplit).not.toBeNull();
    const b = t!.agentSplit!.buckets;
    expect(b.you).toBe(5 * 60);
    expect(b.idle).toBe(3 * 60);
    // Runs: 10 min + (20 → now) = 50 min; 8 measured.
    expect(t!.agentSplit!.noSession).toBeGreaterThan(41 * 60);
    expect(t!.agentSplit!.noSession).toBeLessThan(43 * 60);
    expect((await ann.caller.timers.list()).find((x) => x.issueKey === "PRJ-4")?.agentSplit ?? null).toBeNull();
  });

  it("reads only the stretches of the timers asked about", async () => {
    const { liveSplits } = await import("./activity");
    const { PGlite } = await import("@electric-sql/pglite");
    for (let i = 0; i < 5; i++) {
      await q(
        "INSERT INTO agent_activity (user_id, connection_id, issue_key, session_hash, instance, seq, bucket, started_at, ended_at, created_at) VALUES (?, ?, 'PRJ-5', 'other', 'other', ?, 'you', ?, ?, ?)",
        ann.userId, ann.conn, 100 + i, T0 + i * MIN, T0 + (i + 1) * MIN, Date.now(),
      );
    }
    const [{ n }] = await q<{ n: number }>("SELECT count(*)::int AS n FROM agent_activity WHERE user_id = ? AND issue_key = 'PRJ-1'", ann.userId);
    const read: number[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with apply on the instance below
    const query = PGlite.prototype.query;
    const spy = vi.spyOn(PGlite.prototype, "query").mockImplementation(async function (this: PGliteDb, ...a: Parameters<PGliteDb["query"]>) {
      const r = await query.apply(this, a);
      if (String(a[0]).includes('from "agent_activity"')) read.push(r.rows.length);
      return r;
    } as PGliteDb["query"]);
    try {
      await liveSplits(ann.userId, [{ connectionId: ann.conn, issueKey: "PRJ-1" }]);
    } finally {
      spy.mockRestore();
    }
    expect(read).toEqual([n]);
  });

  it("follows the timer moved to another issue, and leaves the trimmed-away time out", async () => {
    const t = (await ann.caller.timers.list()).find((x) => x.issueKey === "PRJ-2")!;
    await ann.caller.timers.move({ issueKey: "PRJ-2", toIssueKey: "PRJ-6", epoch: t.epoch, force: true });
    expect(await minutes("PRJ-2")).toBe(0);
    expect(await minutes("PRJ-6")).toBe(8);
    // Its runs from minute 24 on taken away: only 20 → 24 of its stretches is left.
    const six = (await ann.caller.timers.list()).find((x) => x.issueKey === "PRJ-6")!;
    await ann.caller.timers.trim({ issueKey: "PRJ-6", seconds: Math.round((Date.now() - (T0 + 24 * MIN)) / 1000), epoch: six.epoch, force: true });
    expect(await minutes("PRJ-6")).toBeCloseTo(4, 1);
  });

  it("gives an issue's split in all and day by day, mine only", async () => {
    const r = await ann.caller.agentActivity.issue({ connectionId: ann.conn, issueKey: "PRJ-1" });
    expect(r.buckets.waiting).toBe(5 * 60);
    expect(r.days.reduce((n, d) => n + d.buckets.you + d.buckets.waiting + d.buckets.following + d.buckets.idle, 0)).toBe(23 * 60);
    expect((await bob.caller.agentActivity.issue({ connectionId: ann.conn, issueKey: "PRJ-1" })).buckets.you).toBe(0);
  });

  it("counts an instant once across issues in the report", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(T0 - 86_400_000).toISOString().slice(0, 10);
    const r = await ann.caller.agentActivity.report({ from, to: today });
    const perIssue = r.rows.reduce((n, x) => n + x.buckets.you + x.buckets.waiting + x.buckets.following + x.buckets.idle, 0);
    const union = r.total.you + r.total.waiting + r.total.following + r.total.idle;
    expect(perIssue).toBeGreaterThan(union);
    expect(union).toBeLessThanOrEqual((Date.now() - T0) / 1000);
  });

  it("shows my split only to the teammates I let see it, while we still share a team", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const range = { from: new Date(T0 - 86_400_000).toISOString().slice(0, 10), to: today };
    await expect(ann.caller.agentActivity.grant({ viewerId: bob.userId })).rejects.toThrow(/shares a team/);
    const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('Web', 1) RETURNING id");
    for (const m of [ann.userId, bob.userId]) await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, m);
    await expect(bob.caller.agentActivity.report({ ...range, userId: ann.userId })).rejects.toThrow(/doesn't share/);
    expect((await ann.caller.agentActivity.viewers()).candidates.map((p) => p.id)).toEqual([bob.userId]);
    await ann.caller.agentActivity.grant({ viewerId: bob.userId });
    expect((await bob.caller.agentActivity.sharedWithMe()).map((p) => p.id)).toEqual([ann.userId]);
    expect((await bob.caller.agentActivity.report({ ...range, userId: ann.userId })).rows.length).toBeGreaterThan(0);
    // Bob leaves the team: the grant stays listed for Ann to revoke, but Bob sees nothing.
    await q("DELETE FROM team_members WHERE user_id = ?", bob.userId);
    await expect(bob.caller.agentActivity.report({ ...range, userId: ann.userId })).rejects.toThrow(/doesn't share/);
    expect((await ann.caller.agentActivity.viewers()).granted).toEqual([expect.objectContaining({ id: bob.userId, sharesTeam: false })]);
    await ann.caller.agentActivity.revoke({ viewerId: bob.userId });
    expect((await ann.caller.agentActivity.viewers()).granted).toEqual([]);
  });

  it("remembers the apps seen and which count as testing", async () => {
    await beat({ apps: [{ id: "com.google.Chrome", name: "Chrome" }, { id: "com.apple.Terminal", name: "Terminal" }] });
    await ann.caller.agentActivity.setTesting({ appId: "com.google.Chrome", testing: true });
    expect((await beat({})).testingApps).toEqual(["com.google.Chrome"]);
    await expect(ann.caller.agentActivity.setTesting({ appId: "nope", testing: true })).rejects.toThrow(/isn't among/);
    await ann.caller.agentActivity.removeApp({ appId: "com.apple.Terminal" });
    expect((await ann.caller.agentActivity.settings()).apps.map((a) => a.appId)).toEqual(["com.google.Chrome"]);
  });
});
