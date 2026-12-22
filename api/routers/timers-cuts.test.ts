import { jiraSignIn } from "../testing/signIn";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hhmm } from "@contracts/time";
import { splitOf, stretchesOf } from "@contracts/timerSplit";

// Holes cut in a timer before its log (contracts/timerCuts.ts): one worklog per piece, at its clock time.
process.env.DATABASE_URL = ":memory:";

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let nextId = 1;
/** The worklog of this log the tracker refuses (1: the first one written, 0: none). */
let refuse = 0;

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/myself")) return json({ accountId: "acc-1", displayName: "Alex", avatarUrls: {} });
    if (url.endsWith("/worklog") && method === "POST") {
      if (refuse > 0 && --refuse === 0) return json({ errorMessages: ["Worklog refused"] }, 400);
      const body = JSON.parse(String(init?.body)) as { timeSpentSeconds: number; started: string };
      return json({ id: `wl-${nextId++}`, ...body, author: { accountId: "acc-1" } });
    }
    return json({ errorMessages: [`unmocked ${method} ${url}`] }, 500);
  }),
);

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
type Hole = [from: Date, to: Date];

/** A Tuesday well past: the clock times of a stopped timer. */
const at = (h: number, m = 0, s = 0, day = 10) => new Date(2026, 10, day, h, m, s);
/** Whole minutes before now: a running timer's. */
const ago = (minutes: number) => new Date(Math.floor(Date.now() / 60_000) * 60_000 - minutes * 60_000);

describe("holes cut in a timer", () => {
  let on: (deviceId?: string) => Caller;
  let me: Caller;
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
    me = on();
    conn = Number((await q("SELECT id FROM connections WHERE user_id = ?", userId))[0].id);
  });

  beforeEach(async () => {
    refuse = 0;
    for (const table of ["timers", "timer_runs", "timer_shares", "timer_ops", "worklogs", "decisions", "week_locks"]) await q(`DELETE FROM ${table}`);
    await q("UPDATE settings SET overlap_policy = 'warn' WHERE user_id = ?", userId);
  });

  /** A timer that ran these stretches (an open last one: still running). */
  async function ran(key: string, runs: [Date, Date | null][]) {
    for (const [a, b] of runs) await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (?, ?, ?, ?, ?)", userId, conn, key, a.getTime(), b?.getTime() ?? null);
    const closed = runs.reduce((s, [a, b]) => s + (b ? b.getTime() - a.getTime() : 0), 0) / 1000;
    const [start, end] = runs[runs.length - 1];
    await q(
      "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, epoch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'Checkout', 5, 1, 1)",
      userId, conn, key, end ? "paused" : "running", start.getTime(), closed, end?.getTime() ?? null,
    );
  }
  const timer = async (key: string, c = me) => (await c.timers.list()).find((t) => t.issueKey === key);
  const cut = async (key: string, holes: Hole[], c = me) =>
    c.timers.setCuts({ issueKey: key, epoch: (await timer(key))?.epoch ?? 0, cuts: holes.map(([from, to]) => ({ from: from.toISOString(), to: to.toISOString() })) });
  const span = (p: { start: Date | number; seconds: number }) => `${hhmm(new Date(p.start))}-${hhmm(new Date(new Date(p.start).getTime() + p.seconds * 1000))}`;
  const pieces = async (key: string) => (await timer(key))?.pieces?.map(span) ?? null;
  const holes = async (key: string) => (await timer(key))?.cuts.map((c) => `${hhmm(c.from)}-${hhmm(c.to)}`) ?? null;
  const logged = async () =>
    (await q("SELECT issue_key, started, time_spent_seconds, comment FROM worklogs ORDER BY started")).map((w) => `${String(w.issue_key)} ${span({ start: Number(w.started), seconds: Number(w.time_spent_seconds) })} ${String(w.comment)}`);
  const state = async () => ({
    timers: (await q("SELECT issue_key, state, started_at, accumulated_seconds, paused_at, cuts FROM timers ORDER BY issue_key")).map((t) => ({ ...t })),
    runs: (await q("SELECT issue_key, started_at, ended_at, logged_at FROM timer_runs ORDER BY issue_key, started_at")).map((x) => ({ ...x })),
  });
  /** Logs the timer's pieces as the page does. */
  const log = async (key: string, extra: Partial<Parameters<Caller["worklogs"]["create"]>[0]> = {}, own?: { start: Date; seconds: number }[]) => {
    const t = await timer(key);
    const list = own ?? t?.pieces ?? [];
    return me.worklogs.create({
      issueKey: key,
      fromTimer: true,
      comment: "Checkout",
      timerEpoch: t?.epoch,
      started: list[0].start.toISOString(),
      seconds: list.reduce((s, p) => s + p.seconds, 0),
      ...(list.length > 1 ? { parts: list.map((p) => ({ started: p.start.toISOString(), seconds: p.seconds })) } : {}),
      ...extra,
    });
  };
  const nineToNoon = () => ran("CUT-1", [[at(9), at(11, 55)]]);
  const two: Hole[] = [[at(10), at(10, 30)], [at(11), at(11, 15)]];

  it("9:00-11:55 with two holes: three worklogs at their clock times, one comment, nothing left", async () => {
    await nineToNoon();
    const r = await cut("CUT-1", two);
    expect(r.elapsedSeconds).toBe(130 * 60);
    const t = await timer("CUT-1");
    expect(t).toMatchObject({ elapsedSeconds: 130 * 60, defaultSeconds: 130 * 60, unbroken: false });
    expect(t?.trackedFrom).toEqual(at(9));
    expect(await pieces("CUT-1")).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55"]);
    await log("CUT-1");
    expect(await logged()).toEqual(["CUT-1 09:00-10:00 Checkout", "CUT-1 10:30-11:00 Checkout", "CUT-1 11:15-11:55 Checkout"]);
    expect(await me.timers.list()).toEqual([]);
    expect(await q("SELECT 1 FROM timer_runs WHERE logged_at IS NULL")).toEqual([]);
  });

  it("a hole changed, then removed: its time comes back", async () => {
    await nineToNoon();
    const before = await state();
    await cut("CUT-1", two);
    await cut("CUT-1", [[at(10), at(10, 45)], two[1]]);
    expect(await holes("CUT-1")).toEqual(["10:00-10:45", "11:00-11:15"]);
    expect((await timer("CUT-1"))?.elapsedSeconds).toBe(115 * 60);
    await cut("CUT-1", []);
    expect(await state()).toEqual(before);
    expect(await timer("CUT-1")).toMatchObject({ elapsedSeconds: 175 * 60, pieces: null, cuts: [], unbroken: true });
  });

  it("refused: all of it, in the future, outside it, on seconds; nothing changes", async () => {
    await nineToNoon();
    const before = await state();
    for (const [holesAsked, message] of [
      [[[at(9), at(11, 55)]], /Nothing would be left/],
      [[[at(8), at(9, 30)]], /wasn't running then/],
      [[[at(10, 0, 30), at(10, 30)]], /whole minutes/],
      [[[at(10), new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3600_000)]], /can't end after now/],
    ] as [Hole[], RegExp][])
      await expect(cut("CUT-1", holesAsked)).rejects.toThrow(message);
    await expect(cut("NOPE-1", [])).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await state()).toEqual(before);
  });

  it("running: cut up to now, paused and resumed as ever; the stop asks for the time without the holes", async () => {
    await ran("CUT-1", [[ago(120), null]]);
    await cut("CUT-1", [[ago(15), ago(0)]]);
    let t = await timer("CUT-1");
    expect(Math.abs((t?.elapsedSeconds ?? 0) - 105 * 60)).toBeLessThan(65);
    expect(t?.trackedFrom).toEqual(ago(120));
    await me.timers.pause({ issueKey: "CUT-1" });
    await me.timers.start({ issueKey: "CUT-1" });
    await cut("CUT-1", [[ago(60), ago(30)], [ago(15), ago(0)]]);
    const stop = await me.timers.stop({ issueKey: "CUT-1" });
    expect(Math.abs(stop.seconds - 75 * 60)).toBeLessThanOrEqual(60);
    const [d] = await q("SELECT payload, revision FROM decisions WHERE state = 'open'");
    expect((JSON.parse(String(d.payload)) as { seconds: number }).seconds).toBe(stop.seconds);
    // Changed while the question is open: it asks for the time as it is now.
    await cut("CUT-1", [[ago(60), ago(30)]]);
    const [after] = await q("SELECT payload, revision FROM decisions WHERE state = 'open'");
    expect((JSON.parse(String(after.payload)) as { seconds: number }).seconds - stop.seconds).toBeGreaterThanOrEqual(14 * 60);
    expect(Number(after.revision)).toBe(Number(d.revision) + 1);
    t = await timer("CUT-1");
    expect(t?.pieces).toHaveLength(2);
  });

  it("across midnight: each piece at its own moment", async () => {
    await ran("CUT-1", [[at(22), at(1, 0, 0, 11)]]);
    await cut("CUT-1", [[at(23, 30), at(0, 15, 0, 11)]]);
    await log("CUT-1");
    expect((await q("SELECT started, time_spent_seconds AS s FROM worklogs ORDER BY started")).map((w) => [Number(w.started), Number(w.s)])).toEqual([
      [at(22).getTime(), 5400],
      [at(0, 15, 0, 11).getTime(), 2700],
    ]);
  });

  it("one piece in a closed week, or over logged time with overlaps refused: nothing is written, the timer is as it was", async () => {
    // Sunday 8 to Monday 9: the first piece is of a closed week.
    await ran("CUT-1", [[at(22, 0, 0, 8), at(1, 0, 0, 9)]]);
    await cut("CUT-1", [[at(23, 30, 0, 8), at(0, 15, 0, 9)]]);
    await me.weeks.close({ week: "2026-11-08" });
    let before = await state();
    await expect(log("CUT-1")).rejects.toThrow();
    expect(await logged()).toEqual([]);
    expect(await state()).toEqual(before);
    await q("DELETE FROM timers");
    await q("DELETE FROM timer_runs");
    await nineToNoon();
    await cut("CUT-1", two);
    await me.worklogs.create({ issueKey: "CUT-9", started: at(11, 20).toISOString(), seconds: 600, comment: "other" });
    await q("UPDATE settings SET overlap_policy = 'block' WHERE user_id = ?", userId);
    before = await state();
    await expect(log("CUT-1")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await logged()).toEqual(["CUT-9 11:20-11:30 other"]);
    expect(await state()).toEqual(before);
  });

  it("the tracker refuses the first piece: timer, runs and holes as they were", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    const before = await state();
    refuse = 1;
    await expect(log("CUT-1")).rejects.toThrow();
    expect(await logged()).toEqual([]);
    expect(await state()).toEqual(before);
    expect(await pieces("CUT-1")).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55"]);
  });

  it("the tracker refuses the second piece: the first stays logged, the rest comes back with its holes", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    refuse = 2;
    await expect(log("CUT-1")).rejects.toThrow();
    expect(await logged()).toEqual(["CUT-1 09:00-10:00 Checkout"]);
    expect(await pieces("CUT-1")).toEqual(["10:30-11:00", "11:15-11:55"]);
    expect(await holes("CUT-1")).toEqual(["11:00-11:15"]);
    expect((await timer("CUT-1"))?.elapsedSeconds).toBe(70 * 60);
    // The hole that was between them is no time of the timer: removing the one left gives back its quarter only.
    await cut("CUT-1", []);
    expect((await timer("CUT-1"))?.elapsedSeconds).toBe(85 * 60);
    await cut("CUT-1", [two[1]]);
    await log("CUT-1");
    expect(await logged()).toHaveLength(3);
    expect(await me.timers.list()).toEqual([]);
  });

  it("an earlier end, the rest kept: only what comes after it, with the hole in it; or dropped", async () => {
    const early = { split: { until: at(11, 55).toISOString(), shares: [], window: { from: at(9).toISOString(), to: at(10, 45).toISOString() } } };
    const upTo = [{ start: at(9), seconds: 3600 }, { start: at(10, 30), seconds: 900 }];
    await nineToNoon();
    await cut("CUT-1", two);
    await log("CUT-1", { ...early, keepRest: true }, upTo);
    expect(await logged()).toEqual(["CUT-1 09:00-10:00 Checkout", "CUT-1 10:30-10:45 Checkout"]);
    expect(await timer("CUT-1")).toMatchObject({ elapsedSeconds: 55 * 60, state: "paused" });
    expect(await holes("CUT-1")).toEqual(["11:00-11:15"]);
    expect(await pieces("CUT-1")).toEqual(["10:45-11:00", "11:15-11:55"]);
    await log("CUT-1");
    expect(await me.timers.list()).toEqual([]);
    expect((await q("SELECT sum(time_spent_seconds) AS s FROM worklogs"))[0].s).toEqual(expect.anything());
    expect((await logged()).slice(2)).toEqual(["CUT-1 10:45-11:00 Checkout", "CUT-1 11:15-11:55 Checkout"]);
    await nineToNoon();
    await cut("CUT-1", two);
    await log("CUT-1", early, upTo);
    expect(await me.timers.list()).toEqual([]);
  });

  it("an earlier end refused by the tracker: all of it back, the rest kept or not", async () => {
    for (const keepRest of [true, false]) {
      await q("DELETE FROM timers");
      await q("DELETE FROM timer_runs");
      await nineToNoon();
      await cut("CUT-1", two);
      const before = await state();
      refuse = 1;
      const window = { from: at(9).toISOString(), to: at(11, 5).toISOString() };
      await expect(log("CUT-1", { keepRest, split: { until: at(11, 55).toISOString(), shares: [], window } }, [{ start: at(9), seconds: 3600 }, { start: at(10, 30), seconds: 1800 }])).rejects.toThrow();
      expect(await state()).toEqual(before);
    }
  });

  it("a duration typed by hand is one block over the holes; its rest is what the holes leave of the time", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    await log("CUT-1", { keepRest: true }, [{ start: at(10, 55), seconds: 3600 }]);
    expect(await logged()).toEqual(["CUT-1 10:55-11:55 Checkout"]);
    expect(await timer("CUT-1")).toMatchObject({ elapsedSeconds: 70 * 60, cuts: [], pieces: null });
    await q("DELETE FROM timers");
    await nineToNoon();
    await cut("CUT-1", two);
    // All of the time, in one block: nothing is left behind.
    await log("CUT-1", { keepRest: true }, [{ start: at(9, 45), seconds: 130 * 60 }]);
    expect(await me.timers.list()).toEqual([]);
  });

  it("the rest of a shorter log can be cut too, though no run shows it", async () => {
    await nineToNoon();
    await log("CUT-1", { keepRest: true }, [{ start: at(9), seconds: 3600 }]);
    await cut("CUT-1", [[at(10, 30), at(11)]]);
    expect(await pieces("CUT-1")).toEqual(["10:00-10:30", "11:00-11:55"]);
    // Resumed, the hole stays where it was cut.
    await me.timers.start({ issueKey: "CUT-1" });
    expect(await holes("CUT-1")).toEqual(["10:30-11:00"]);
    expect((await pieces("CUT-1"))?.slice(0, 2)).toEqual(["10:00-10:30", "11:00-11:55"]);
  });

  it("two timers side by side, a hole in one: the time there is the other's alone, before and after its log", async () => {
    await ran("CUT-1", [[at(9), at(11)]]);
    await ran("CUT-2", [[at(9), at(11)]]);
    await cut("CUT-1", [[at(10), at(10, 30)]]);
    const view = async (key: string) => {
      const s = await me.timers.split({ issueKey: key });
      return splitOf(s.target, stretchesOf(s.target, s.runs, s.shares), {}, s.trackedSeconds);
    };
    const own = await view("CUT-1");
    expect([own.aloneSeconds, own.groups[0].seconds, own.toLogSeconds]).toEqual([0, 90 * 60, 90 * 60]);
    expect(own.pieces?.map(span)).toEqual(["09:00-10:00", "10:30-11:00"]);
    const other = await view("CUT-2");
    expect([other.aloneSeconds, other.groups[0].seconds]).toEqual([30 * 60, 90 * 60]);
    const s = await me.timers.split({ issueKey: "CUT-1" });
    const half = { until: at(11).toISOString(), shares: [{ with: own.groups[0].others, bp: 5000 }] };
    // The second piece refused: the share of the first hour stays, the rest is to log again.
    refuse = 2;
    const tiles = [{ start: at(9), seconds: 1800 }, { start: at(10, 30), seconds: 900 }];
    await expect(log("CUT-1", { split: half }, tiles)).rejects.toThrow();
    expect((await timer("CUT-1"))?.elapsedSeconds).toBe(30 * 60);
    expect((await me.timers.split({ issueKey: "CUT-2" })).shares).toEqual([{ timer: s.target, start: at(9).getTime(), end: at(10).getTime(), bp: 5000 }]);
    await log("CUT-1", { split: half }, [tiles[1]]);
    const left = await view("CUT-2");
    expect([left.aloneSeconds, left.groups[0].seconds]).toEqual([30 * 60, 90 * 60]);
    expect(await timer("CUT-2")).toMatchObject({ elapsedSeconds: 7200, cuts: [], pieces: null });
  });

  it("an interval of another timer takes the time beside it: a hole there goes with it, and comes back if that log fails", async () => {
    await ran("CUT-1", [[at(9), at(11)]]);
    await ran("CUT-2", [[at(9), at(12)]]);
    await cut("CUT-2", [[at(9, 30), at(10)], [at(11, 15), at(11, 30)]]);
    const before = await state();
    const window = { split: { until: at(11).toISOString(), shares: [], window: { from: at(9).toISOString(), to: at(11).toISOString() } } };
    refuse = 1;
    await expect(log("CUT-1", window, [{ start: at(9), seconds: 7200 }])).rejects.toThrow();
    expect(await state()).toEqual(before);
    await log("CUT-1", window, [{ start: at(9), seconds: 7200 }]);
    // Its half hour in the hole was never the other's: it keeps it, uncounted.
    const t = await timer("CUT-2");
    expect(t?.cuts.map((c) => hhmm(c.from))).toContain("11:15");
    expect(t?.elapsedSeconds).toBe(45 * 60);
  });

  it("moved, the holes go with it; onto an issue with a timer, both keep theirs", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    expect(await me.timers.move({ issueKey: "CUT-1", toIssueKey: "CUT-3" })).toMatchObject({ seconds: 130 * 60, total: 130 * 60 });
    expect(await pieces("CUT-3")).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55"]);
    await ran("CUT-4", [[at(14), at(16)]]);
    await cut("CUT-4", [[at(15), at(15, 20)]]);
    expect(await me.timers.move({ issueKey: "CUT-3", toIssueKey: "CUT-4" })).toMatchObject({ merged: true, total: 230 * 60, toLog: 230 * 60 });
    expect(await holes("CUT-4")).toEqual(["10:00-10:30", "11:00-11:15", "15:00-15:20"]);
    expect(await pieces("CUT-4")).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55", "14:00-15:00", "15:20-16:00"]);
  });

  it("its last minutes trimmed: a hole past the new end goes, one across it ends there; discarded, all goes", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    // 11:55 less 85 minutes it ran: 10:30, right after the first hole.
    expect(await me.timers.trim({ issueKey: "CUT-1", seconds: 90 * 60 })).toMatchObject({ elapsedSeconds: 60 * 60 });
    expect(await holes("CUT-1")).toEqual(["10:00-10:25"]);
    await me.timers.discard({ issueKey: "CUT-1" });
    await me.timers.start({ issueKey: "CUT-1" });
    expect(await timer("CUT-1")).toMatchObject({ cuts: [], pieces: null });
  });

  it("two devices: a page behind changes nothing, stopped or running, nor logs the timer as it was", async () => {
    const phone = on("device-phone-1");
    const laptop = on("device-laptop-1");
    await nineToNoon();
    const seen = (await timer("CUT-1", laptop))?.epoch ?? 0;
    // The hole made on the phone is on the laptop at its next read.
    await cut("CUT-1", [two[0]], phone);
    expect((await timer("CUT-1", laptop))?.cuts).toHaveLength(1);
    await expect(laptop.timers.setCuts({ issueKey: "CUT-1", epoch: seen, cuts: [] })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(laptop.worklogs.create({ issueKey: "CUT-1", fromTimer: true, timerEpoch: seen, started: at(9).toISOString(), seconds: 175 * 60 })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await logged()).toEqual([]);
    // Running on the laptop, cut from the phone: the laptop keeps running it.
    await laptop.timers.start({ issueKey: "CUT-2" });
    await q("UPDATE timers SET started_at = ? WHERE issue_key = 'CUT-2'", ago(60).getTime());
    await q("UPDATE timer_runs SET started_at = ? WHERE issue_key = 'CUT-2'", ago(60).getTime());
    await cut("CUT-2", [[ago(30), ago(20)]], phone);
    expect(await timer("CUT-2", laptop)).toMatchObject({ state: "running", ownedHere: true });
  });

  it("the same action sent twice (an answer lost) is done once", async () => {
    await nineToNoon();
    const input = { issueKey: "CUT-1", epoch: 5, opId: "cut-op-0001", cuts: [{ from: two[0][0].toISOString(), to: two[0][1].toISOString() }] };
    const first = await me.timers.setCuts(input);
    expect(await me.timers.setCuts(input)).toEqual(first);
  });

  it("the day an agent reads: one row per piece, the holes are gaps", async () => {
    await nineToNoon();
    await cut("CUT-1", two);
    const { worklogDays } = await import("../agent/worklogs");
    const read = await worklogDays(me, userId, { from: "2026-11-10", to: "2026-11-10" });
    if ("error" in read) throw new Error(read.error);
    expect(read.days[0].timers.map((t) => `${t.start}-${t.end}`)).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55"]);
    expect(read.days[0].timersSeconds).toBe(130 * 60);
    expect(read.days[0].gaps.slice(0, 2).map((g) => `${g.start}-${g.end}`)).toEqual(["10:00-10:30", "11:00-11:15"]);
  });
});
