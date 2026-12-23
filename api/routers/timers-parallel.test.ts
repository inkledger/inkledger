import { jiraSignIn } from "../testing/signIn";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { clipStretches, groupKey, ownSeconds, splitOf, stretchesOf, timerId } from "@contracts/timerSplit";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let nextId = 1;
/** The next worklog the tracker refuses (a log that then fails: its timer's time goes back). */
let refuseWorklog = false;
/** What happens elsewhere while the refused worklog is on its way (another device), before the answer. */
let meanwhile: (() => Promise<void>) | null = null;

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/myself")) return json({ accountId: "acc-1", displayName: "Mario", avatarUrls: {} });
    if (url.endsWith("/worklog") && method === "POST" && refuseWorklog) {
      refuseWorklog = false;
      const other = meanwhile;
      meanwhile = null;
      await other?.();
      return json({ errorMessages: ["Worklog refused"] }, 400);
    }
    if (url.endsWith("/worklog") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { timeSpentSeconds: number; started: string };
      return json({ id: `wl-${nextId++}`, ...body, author: { accountId: "acc-1" } });
    }
    return json({ errorMessages: [`unmocked ${method} ${url}`] }, 500);
  }),
);

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;

describe("timers side by side", () => {
  let on: (deviceId?: string) => Caller;
  let caller: Caller;
  let userId = 0;
  let conn = 0;

  beforeAll(async () => {
    const c = await import("../queries/connection");
    await c.resetDbForTests();
    const { appRouter } = await import("../router");
    const resHeaders = new Headers();
    await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username: "m@x.it", secret: "t" });
    const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
    const { userFromRequest } = await import("../context");
    const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
    userId = ctx.user!.id;
    on = (deviceId) => appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId, deviceId });
    caller = on();
    const [row] = await q("SELECT id FROM connections WHERE user_id = ?", userId);
    conn = Number(row.id);
  });

  const reset = async () => {
    await q("DELETE FROM timers");
    await q("DELETE FROM timer_runs");
    await q("DELETE FROM timer_shares");
    await q("DELETE FROM todo_sessions");
    await q("UPDATE settings SET overlap_policy = 'warn' WHERE user_id = ?", userId);
  };
  const running = async (c: Caller = caller) => (await c.timers.list()).filter((t) => t.state === "running").map((t) => t.issueKey).sort();

  it("concurrent switch starts leave a single running timer (the default mode)", async () => {
    await reset();
    await Promise.all([caller.timers.start({ issueKey: "PAR-7" }), caller.timers.start({ issueKey: "PAR-8" }), caller.timers.start({ issueKey: "PAR-9" })]);
    expect(await running()).toHaveLength(1);
  });

  it("alongside: the running ones run on; a switch then pauses them all and names every one", async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    const r = await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    expect(r.switchedFromAll).toEqual([]);
    await caller.timers.start({ issueKey: "PAR-3", mode: "alongside" });
    expect(await running()).toEqual(["PAR-1", "PAR-2", "PAR-3"]);
    await q("UPDATE timers SET accumulated_seconds = 600");
    const s = await caller.timers.start({ issueKey: "PAR-4" });
    expect(s.switchedFromAll.map((x) => x.issueKey).sort()).toEqual(["PAR-1", "PAR-2", "PAR-3"]);
    expect(s.switchedFrom?.issueKey).toBe(s.switchedFromAll.at(-1)?.issueKey);
    expect(await running()).toEqual(["PAR-4"]);
    // Every start and pause left its run: one open (PAR-4), the others closed.
    const open = await q("SELECT issue_key FROM timer_runs WHERE ended_at IS NULL");
    expect(open.map((x) => x.issue_key)).toEqual(["PAR-4"]);
  });

  it("refused while overlapping time is refused, and from a gap's start", async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    await q("UPDATE settings SET overlap_policy = 'block' WHERE user_id = ?", userId);
    await expect(caller.timers.start({ issueKey: "PAR-2", mode: "alongside" })).rejects.toMatchObject({ code: "CONFLICT" });
    // Alone, alongside is only a start (a take-over keeps it): never refused.
    await expect(caller.timers.start({ issueKey: "PAR-1", mode: "alongside" })).resolves.toMatchObject({ ok: true });
    await q("UPDATE settings SET overlap_policy = 'warn' WHERE user_id = ?", userId);
    await expect(caller.timers.start({ issueKey: "PAR-2", mode: "alongside", from: new Date(Date.now() - 60_000).toISOString() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("another device's timer is left alone alongside (no take-over needed); the heartbeat renews all of this device's", async () => {
    await reset();
    const laptop = on("device-laptop-1");
    const phone = on("device-phone-1");
    await laptop.timers.start({ issueKey: "PAR-1" });
    await phone.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    await phone.timers.start({ issueKey: "PAR-3", mode: "alongside" });
    expect(await running(phone)).toEqual(["PAR-1", "PAR-2", "PAR-3"]);
    await q("UPDATE timers SET lease_until = ? WHERE owner_device = 'device-phone-1'", Date.now() + 1000);
    expect(await phone.timers.heartbeat()).toMatchObject({ owned: true });
    const leases = await q("SELECT lease_until FROM timers WHERE owner_device = 'device-phone-1'");
    expect(leases.every((l) => Number(l.lease_until) > Date.now() + 60_000)).toBe(true);
  });

  it("pausing one timer leaves the TODO worked on with another running", async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    const [todo] = await q("INSERT INTO todos (user_id, text, connection_id, issue_key, position, created_at, updated_at) VALUES (?, 'review', ?, 'PAR-1', 0, 1, 1) RETURNING id", userId, conn);
    await q("INSERT INTO todo_sessions (user_id, todo_id, label, linked, started_at) VALUES (?, ?, 'review', 1, ?)", userId, todo.id, Date.now());
    await caller.timers.pause({ issueKey: "PAR-2" });
    expect(await q("SELECT 1 FROM todo_sessions WHERE ended_at IS NULL")).toHaveLength(1);
    await caller.timers.pause({ issueKey: "PAR-1" });
    expect(await q("SELECT 1 FROM todo_sessions WHERE ended_at IS NULL")).toHaveLength(0);
  });

  it("each is offered all its time; A logs 60 % of the 40 min with B, B still all of its own", async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    await caller.timers.stop({ issueKey: "PAR-1" });
    await caller.timers.stop({ issueKey: "PAR-2" });
    // As they ran: A 9:00–11:00, B 10:20–11:30 (a day of last month).
    const d = new Date();
    d.setDate(d.getDate() - 20);
    const at = (h: number, m = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
    await q("DELETE FROM timer_runs");
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, 'PAR-1', ?, ?), (?, ?, 'PAR-2', ?, ?)", userId, conn, at(9), at(11), userId, conn, at(10, 20), at(11, 30));
    await q("UPDATE timers SET accumulated_seconds = 7200, paused_at = ? WHERE issue_key = 'PAR-1'", at(11));
    await q("UPDATE timers SET accumulated_seconds = 4200, paused_at = ? WHERE issue_key = 'PAR-2'", at(11, 30));
    const A = timerId(conn, "PAR-1");
    const B = timerId(conn, "PAR-2");
    expect((await caller.timers.list()).map((t) => [t.issueKey, t.overlapSeconds, t.defaultSeconds])).toEqual(
      expect.arrayContaining([
        ["PAR-1", 2400, 7200],
        ["PAR-2", 2400, 4200],
      ]),
    );

    const a = await caller.timers.split({ issueKey: "PAR-1" });
    expect(a.trackedSeconds).toBe(7200);
    const mine = splitOf(A, stretchesOf(A, a.runs, a.shares), { [groupKey([B])]: 6000 }, a.trackedSeconds);
    expect([mine.toLogSeconds, mine.pieces]).toEqual([104 * 60, [{ start: at(9), seconds: 104 * 60 }]]);
    await caller.worklogs.create({
      issueKey: "PAR-1",
      seconds: mine.toLogSeconds,
      started: new Date(at(9)).toISOString(),
      fromTimer: true,
      split: { until: a.until.toISOString(), shares: [{ with: [B], bp: 6000 }] },
    });
    expect((await caller.timers.list()).map((t) => t.issueKey)).toEqual(["PAR-2"]);
    expect(await q("SELECT issue_key, started_at, ended_at, share_bp FROM timer_shares")).toEqual([
      { issue_key: "PAR-1", started_at: at(10, 20), ended_at: at(11), share_bp: 6000 },
    ]);

    const b = await caller.timers.split({ issueKey: "PAR-2" });
    const theirs = splitOf(B, stretchesOf(B, b.runs, b.shares), {}, b.trackedSeconds);
    expect(theirs.groups[0].bp).toBe(10000);
    expect([theirs.toLogSeconds, theirs.pieces]).toEqual([70 * 60, [{ start: at(10, 20), seconds: 70 * 60 }]]);
    expect((await caller.timers.list())[0].defaultSeconds).toBe(70 * 60);
  });

  /** A 9:00–11:00 and B 10:20–11:30, both stopped (a day of last month). */
  const ranTogether = async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    await caller.timers.stop({ issueKey: "PAR-1" });
    await caller.timers.stop({ issueKey: "PAR-2" });
    const d = new Date();
    d.setDate(d.getDate() - 20);
    const at = (h: number, m = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
    await q("DELETE FROM timer_runs");
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, 'PAR-1', ?, ?), (?, ?, 'PAR-2', ?, ?)", userId, conn, at(9), at(11), userId, conn, at(10, 20), at(11, 30));
    await q("UPDATE timers SET accumulated_seconds = 7200, paused_at = ? WHERE issue_key = 'PAR-1'", at(11));
    await q("UPDATE timers SET accumulated_seconds = 4200, paused_at = ? WHERE issue_key = 'PAR-2'", at(11, 30));
    return { at, A: timerId(conn, "PAR-1"), B: timerId(conn, "PAR-2") };
  };
  const runsOf = async (key: string) =>
    (await q("SELECT started_at, ended_at, logged_at FROM timer_runs WHERE issue_key = ? ORDER BY started_at", key)).map((r) => [
      Number(r.started_at),
      Number(r.ended_at),
      r.logged_at !== null,
    ]);

  it("A logs 9:00–10:40, the rest kept: all of the interval A's, B keeps only its time after it", async () => {
    const { at, A, B } = await ranTogether();
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    const s = clipStretches(stretchesOf(A, a.runs, a.shares), { from: at(9), to: at(10, 40) });
    expect(splitOf(A, s, {}, ownSeconds(s)).toLogSeconds).toBe(100 * 60);
    await caller.worklogs.create({
      issueKey: "PAR-1",
      seconds: 100 * 60,
      started: new Date(at(9)).toISOString(),
      fromTimer: true,
      keepRest: true,
      // A share sent lower is not taken: an interval picked is the timer's whole.
      split: { until: a.until.toISOString(), shares: [{ with: [B], bp: 6000 }], window: { from: new Date(at(9)).toISOString(), to: new Date(at(10, 40)).toISOString() } },
    });
    // A keeps its 20 min after the interval; B loses its 20 min inside it.
    expect(await q("SELECT issue_key, state, accumulated_seconds FROM timers ORDER BY issue_key")).toEqual([
      { issue_key: "PAR-1", state: "paused", accumulated_seconds: 1200 },
      { issue_key: "PAR-2", state: "paused", accumulated_seconds: 3000 },
    ]);
    expect(await q("SELECT issue_key, started_at, ended_at, share_bp FROM timer_shares")).toEqual([
      { issue_key: "PAR-1", started_at: at(10, 20), ended_at: at(10, 40), share_bp: 10000 },
    ]);
    expect(await runsOf("PAR-1")).toEqual([
      [at(9), at(10, 40), true],
      [at(10, 40), at(11), false],
    ]);
    expect(await runsOf("PAR-2")).toEqual([[at(10, 40), at(11, 30), false]]);
    const [log] = await q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'PAR-1' ORDER BY id DESC LIMIT 1");
    expect([Number(log.started), log.time_spent_seconds]).toEqual([at(9), 100 * 60]);

    // B: 20 min with A's rest, then alone; 50 min in all, nothing counted twice.
    const b = await caller.timers.split({ issueKey: "PAR-2" });
    const theirs = stretchesOf(B, b.runs, b.shares);
    expect(theirs.stretches.map((x) => [x.start, x.end, x.recorded])).toEqual([[at(10, 40), at(11), {}]]);
    expect(theirs.alone).toEqual([{ start: at(11), end: at(11, 30) }]);
    expect(splitOf(B, theirs, {}, b.trackedSeconds).toLogSeconds).toBe(50 * 60);
  });

  it("A logs 9:30–10:40, the rest dropped: A goes, B keeps only its time after the interval, alone", async () => {
    const { at } = await ranTogether();
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    await caller.worklogs.create({
      issueKey: "PAR-1",
      seconds: 70 * 60,
      started: new Date(at(9, 30)).toISOString(),
      fromTimer: true,
      split: { until: a.until.toISOString(), shares: [], window: { from: new Date(at(9, 30)).toISOString(), to: new Date(at(10, 40)).toISOString() } },
    });
    expect(await q("SELECT issue_key, accumulated_seconds FROM timers")).toEqual([{ issue_key: "PAR-2", accumulated_seconds: 3000 }]);
    expect(await runsOf("PAR-1")).toEqual([[at(9, 30), at(10, 40), true]]);
    const b = await caller.timers.split({ issueKey: "PAR-2" });
    const theirs = stretchesOf(timerId(conn, "PAR-2"), b.runs, b.shares);
    expect(theirs.stretches).toEqual([]);
    expect(theirs.alone).toEqual([{ start: at(10, 40), end: at(11, 30) }]);
  });

  it("B wholly inside the interval A picked: nothing left of it, its timer goes", async () => {
    const { at } = await ranTogether();
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    await q("UPDATE timer_runs SET ended_at = ? WHERE issue_key = 'PAR-2'", at(10, 50));
    await q("UPDATE timers SET accumulated_seconds = 1800 WHERE issue_key = 'PAR-2'");
    await caller.worklogs.create({
      issueKey: "PAR-1",
      seconds: 120 * 60,
      started: new Date(at(9)).toISOString(),
      fromTimer: true,
      split: { until: a.until.toISOString(), shares: [], window: { from: new Date(at(9)).toISOString(), to: new Date(at(11)).toISOString() } },
    });
    expect(await q("SELECT issue_key FROM timers")).toEqual([]);
    expect(await runsOf("PAR-2")).toEqual([]);
  });

  it("a log of an interval that then fails puts every timer back: A, B cut short, C taken whole", async () => {
    const { at } = await ranTogether();
    // C ran 10:30-10:50, wholly inside the interval.
    await caller.timers.start({ issueKey: "PAR-3", mode: "alongside" });
    await caller.timers.stop({ issueKey: "PAR-3" });
    await q("DELETE FROM timer_runs WHERE issue_key = 'PAR-3'");
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, 'PAR-3', ?, ?)", userId, conn, at(10, 30), at(10, 50));
    await q("UPDATE timers SET accumulated_seconds = 1200, paused_at = ? WHERE issue_key = 'PAR-3'", at(10, 50));
    const timersBefore = await q("SELECT issue_key, state, accumulated_seconds FROM timers ORDER BY issue_key");
    const runsBefore = await q("SELECT issue_key, started_at, ended_at, logged_at FROM timer_runs ORDER BY issue_key, started_at");
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    refuseWorklog = true;
    await expect(
      caller.worklogs.create({
        issueKey: "PAR-1",
        seconds: 100 * 60,
        started: new Date(at(9)).toISOString(),
        fromTimer: true,
        split: { until: a.until.toISOString(), shares: [], window: { from: new Date(at(9)).toISOString(), to: new Date(at(10, 40)).toISOString() } },
      }),
    ).rejects.toBeTruthy();
    expect(await q("SELECT issue_key, state, accumulated_seconds FROM timers ORDER BY issue_key")).toEqual(timersBefore);
    expect(await q("SELECT issue_key, started_at, ended_at, logged_at FROM timer_runs ORDER BY issue_key, started_at")).toEqual(runsBefore);
    expect(await q("SELECT count(*)::int AS n FROM timer_shares")).toEqual([{ n: 0 }]);
  });

  /** A paused 3 h to 1 h ago; B running beside it from 100 min ago. */
  const besideRunning = async () => {
    await reset();
    const now = Date.now();
    const ago = (min: number) => now - min * 60_000;
    await caller.timers.start({ issueKey: "PAR-1" });
    await caller.timers.stop({ issueKey: "PAR-1" });
    await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    await q("DELETE FROM timer_runs");
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, 'PAR-1', ?, ?)", userId, conn, ago(180), ago(60));
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at) VALUES (?, ?, 'PAR-2', ?)", userId, conn, ago(100));
    await q("UPDATE timers SET accumulated_seconds = 7200, paused_at = ? WHERE issue_key = 'PAR-1'", ago(60));
    await q("UPDATE timers SET accumulated_seconds = 0, started_at = ? WHERE issue_key = 'PAR-2'", ago(100));
    return { ago };
  };
  /** A logs the 2 h it ran, an interval: B gives up its 40 min beside it; the worklog then fails. */
  const failingInterval = async (ago: (min: number) => number) => {
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    refuseWorklog = true;
    await expect(
      caller.worklogs.create({
        issueKey: "PAR-1",
        seconds: 120 * 60,
        started: new Date(ago(180)).toISOString(),
        fromTimer: true,
        split: { until: a.until.toISOString(), shares: [], window: { from: new Date(ago(180)).toISOString(), to: new Date(ago(60)).toISOString() } },
      }),
    ).rejects.toBeTruthy();
  };

  it("B paused from another device while A's log was on its way, then the log failed: B gets its 40 min back as a delta, its run stays closed", async () => {
    const { ago } = await besideRunning();
    meanwhile = async () => {
      // B as cut: its count and runs from 60 min ago, then paused now elsewhere.
      await on("other-device").timers.pause({ issueKey: "PAR-2", force: true });
    };
    await failingInterval(ago);
    const [b] = await q("SELECT state, accumulated_seconds, paused_at FROM timers WHERE issue_key = 'PAR-2'");
    expect(b.state).toBe("paused");
    // All of its 100 min (the pause's own seconds aside).
    const counted = Number(b.accumulated_seconds);
    const ran = Math.floor((Number(b.paused_at) - ago(100)) / 1000);
    expect(Math.abs(counted - ran)).toBeLessThanOrEqual(2);
    const runs = await q("SELECT started_at, ended_at, logged_at FROM timer_runs WHERE issue_key = 'PAR-2' ORDER BY started_at");
    expect(runs.map((r) => [Number(r.started_at), r.ended_at === null ? null : Number(r.ended_at), r.logged_at])).toEqual([[ago(100), Number(b.paused_at), null]]);
  });

  it("B logged while A's log was on its way, then A's log failed: B stays logged, never back, nothing counted twice", async () => {
    const { ago } = await besideRunning();
    meanwhile = async () => {
      // B logged elsewhere: its timer gone, its runs consumed.
      await q("DELETE FROM timers WHERE issue_key = 'PAR-2'");
      await q("UPDATE timer_runs SET logged_at = ?, ended_at = coalesce(ended_at, ?) WHERE issue_key = 'PAR-2'", Date.now(), Date.now());
    };
    await failingInterval(ago);
    expect(await q("SELECT issue_key FROM timers ORDER BY issue_key")).toEqual([{ issue_key: "PAR-1" }]);
    expect(await q("SELECT count(*)::int AS n FROM timer_runs WHERE issue_key = 'PAR-2' AND logged_at IS NULL")).toEqual([{ n: 0 }]);
  });

  it("an interval with none of the timer's time is refused, the timer left as it was", async () => {
    const { at, B } = await ranTogether();
    const a = await caller.timers.split({ issueKey: "PAR-1" });
    await expect(
      caller.worklogs.create({
        issueKey: "PAR-1",
        seconds: 600,
        started: new Date(at(12)).toISOString(),
        fromTimer: true,
        split: { until: a.until.toISOString(), shares: [{ with: [B], bp: 10000 }], window: { from: new Date(at(12)).toISOString(), to: new Date(at(13)).toISOString() } },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await q("SELECT accumulated_seconds FROM timers WHERE issue_key = 'PAR-1'")).toEqual([{ accumulated_seconds: 7200 }]);
    expect(await runsOf("PAR-1")).toEqual([[at(9), at(11), false]]);
  });

  it("an interval goes with a start before its end", async () => {
    const now = new Date().toISOString();
    await expect(
      caller.worklogs.create({ issueKey: "PAR-1", seconds: 600, started: now, fromTimer: true, split: { until: now, shares: [], window: { from: now, to: now } } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a split only goes with a timer's log", async () => {
    await expect(
      caller.worklogs.create({ issueKey: "PAR-1", seconds: 600, started: new Date().toISOString(), split: { until: new Date().toISOString(), shares: [] } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a discarded timer gives the time it ran with another back to it", async () => {
    await reset();
    await caller.timers.start({ issueKey: "PAR-1" });
    await caller.timers.start({ issueKey: "PAR-2", mode: "alongside" });
    await caller.timers.stop({ issueKey: "PAR-1" });
    await caller.timers.stop({ issueKey: "PAR-2" });
    await q("UPDATE timer_runs SET started_at = started_at - 3600000");
    await caller.timers.discard({ issueKey: "PAR-1" });
    const b = await caller.timers.split({ issueKey: "PAR-2" });
    expect(stretchesOf(timerId(conn, "PAR-2"), b.runs, b.shares).stretches).toEqual([]);
  });
});
