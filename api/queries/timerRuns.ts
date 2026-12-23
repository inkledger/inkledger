// When each timer actually ran (timer_runs) and the shares logs took of the
// time two ran together (timer_shares): what a log of timers run side by side
// splits (contracts/timerSplit.ts). Written inside the timer lock's
// transaction by the timer actions; a run is kept while it shares time with a
// run not logged yet, then pruned.
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { timerRuns, timers as timerRows, timerShares } from "@db/schema";
import { cededOf, timerId, type SplitRun, type SplitShare } from "@contracts/timerSplit";
import { intervalsOf, parseCuts, without, type Interval } from "@contracts/timerCuts";
import type { getDb, Tx } from "./connection";

type Db = ReturnType<typeof getDb>;

/** A timer by its issue: what its runs are kept by. */
export type TimerRef = { userId: number; connectionId: number; issueKey: string };

const runsOf = (t: TimerRef) => and(eq(timerRuns.userId, t.userId), eq(timerRuns.connectionId, t.connectionId), eq(timerRuns.issueKey, t.issueKey));
const unlogged = isNull(timerRuns.loggedAt);

/** The timer starts running at `at` (one open run per timer: a second open is a no-op). */
export async function openRun(db: Db | Tx, t: TimerRef, at: Date) {
  await db.insert(timerRuns).values({ ...t, startedAt: at }).onConflictDoNothing();
}

/** The timer stops running at `at` (never before its run began). */
export async function closeRun(db: Db | Tx, t: TimerRef, at: Date) {
  await db
    .update(timerRuns)
    .set({ endedAt: sql`greatest(${timerRuns.startedAt}, ${at.getTime()})` })
    .where(and(runsOf(t), isNull(timerRuns.endedAt)));
}

/**
 * Away time out of the timer's runs: its last `seconds` before `end` (now
 * for a running timer, its pause otherwise), the newest runs first. An open
 * run ends there; the caller opens the next one when the timer runs on.
 */
export async function trimRuns(db: Db | Tx, t: TimerRef, seconds: number, end: Date) {
  const runs = await db.select().from(timerRuns).where(and(runsOf(t), unlogged)).orderBy(sql`${timerRuns.startedAt} desc`);
  let left = seconds * 1000;
  for (const r of runs) {
    if (left <= 0) break;
    const until = (r.endedAt ?? end).getTime();
    const length = Math.max(0, until - r.startedAt.getTime());
    if (length <= left) {
      await db.delete(timerRuns).where(eq(timerRuns.id, r.id));
      left -= length;
    } else {
      await db.update(timerRuns).set({ endedAt: new Date(until - left) }).where(eq(timerRuns.id, r.id));
      left = 0;
    }
  }
}

/** The runs and shares of a timer go to another issue (moved, merged, its key changed). Open runs must be closed first. */
export async function renameRuns(db: Db | Tx, userId: number, from: Omit<TimerRef, "userId">, to: Omit<TimerRef, "userId">) {
  const a = { userId, ...from };
  await db.update(timerRuns).set({ connectionId: to.connectionId, issueKey: to.issueKey }).where(runsOf(a));
  await db
    .update(timerShares)
    .set({ connectionId: to.connectionId, issueKey: to.issueKey })
    .where(and(eq(timerShares.userId, userId), eq(timerShares.connectionId, from.connectionId), eq(timerShares.issueKey, from.issueKey)));
}

/** A discarded timer's time never happened: its runs not logged go (the time beside it is then the others' own). */
export async function discardRuns(db: Db | Tx, t: TimerRef) {
  await db.delete(timerRuns).where(and(runsOf(t), unlogged));
}

/** What a log consumed, to put back when its worklog then fails. */
export type Consumed = {
  restore: { id: number; startedAt: Date; endedAt: Date | null; loggedAt: Date | null }[];
  added: number[];
  shares: number[];
  /** Runs left out of a log and dropped with its timer (`dropRuns`): put back as they were. */
  dropped: (TimerRef & { startedAt: Date; endedAt: Date | null })[];
};

/**
 * A log takes the timer's runs up to `until` (the stop, or when the dialog of
 * a running timer opened): marked logged, a run crossing `until` cut there,
 * its rest still to be logged. With `from` (a log of an interval the user
 * picked), only from there: a run crossing it is cut there too, its part
 * before still to be logged.
 */
export async function consumeRuns(db: Db | Tx, t: TimerRef, until: Date, now: Date, from?: Date): Promise<Consumed> {
  const after = from ? or(isNull(timerRuns.endedAt), gt(timerRuns.endedAt, from)) : undefined;
  const runs = await db.select().from(timerRuns).where(and(runsOf(t), unlogged, lt(timerRuns.startedAt, until), after));
  const consumed: Consumed = { restore: [], added: [], shares: [], dropped: [] };
  for (const r of runs) {
    consumed.restore.push({ id: r.id, startedAt: r.startedAt, endedAt: r.endedAt, loggedAt: r.loggedAt });
    if (from && r.startedAt.getTime() < from.getTime()) {
      await db.update(timerRuns).set({ startedAt: from }).where(eq(timerRuns.id, r.id));
      const [before] = await db
        .insert(timerRuns)
        .values({ ...t, startedAt: r.startedAt, endedAt: from })
        .returning({ id: timerRuns.id });
      consumed.added.push(before.id);
    }
    if (r.endedAt && r.endedAt.getTime() <= until.getTime()) {
      await db.update(timerRuns).set({ loggedAt: now }).where(eq(timerRuns.id, r.id));
      continue;
    }
    await db.update(timerRuns).set({ endedAt: until, loggedAt: now }).where(eq(timerRuns.id, r.id));
    const [rest] = await db
      .insert(timerRuns)
      .values({ ...t, startedAt: until, endedAt: r.endedAt })
      .returning({ id: timerRuns.id });
    consumed.added.push(rest.id);
  }
  return consumed;
}

/**
 * A timer logged for part of its time and gone (its rest dropped): the runs
 * left out go, as a discarded timer's do (the time beside them is then the
 * others' own), noted in `c` to be put back if the log fails.
 */
export async function dropRuns(db: Db | Tx, t: TimerRef, c: Consumed) {
  const left = await db.select().from(timerRuns).where(and(runsOf(t), unlogged));
  for (const r of left) if (!c.added.includes(r.id)) c.dropped.push({ ...t, startedAt: r.startedAt, endedAt: r.endedAt });
  // Pieces the log itself cut off are already undone by deleting them.
  await discardRuns(db, t);
  c.added = c.added.filter((id) => !left.some((r) => r.id === id));
}

/** When the timer ran, not logged yet (an open run up to `now`), its holes not taken out. */
export async function ranOf(db: Db | Tx, t: TimerRef, now: Date): Promise<Interval[]> {
  const runs = await db.select().from(timerRuns).where(and(runsOf(t), unlogged)).orderBy(timerRuns.startedAt);
  return runs.map((r) => ({ start: r.startedAt.getTime(), end: (r.endedAt ?? now).getTime() })).filter((r) => r.end > r.start);
}

/**
 * The timer's holes settled by its log: their time out of its runs not
 * logged yet for good, so what the log marks is only what it logs. What went,
 * to give back with `uncedeRuns`.
 */
export async function punchRuns(db: Db | Tx, t: TimerRef, holes: readonly Interval[]): Promise<Interval[]> {
  const gone: Interval[] = [];
  for (const h of holes) {
    const from = new Date(h.start);
    const to = new Date(h.end);
    const runs = await db.select().from(timerRuns).where(and(runsOf(t), unlogged, lt(timerRuns.startedAt, to), or(isNull(timerRuns.endedAt), gt(timerRuns.endedAt, from))));
    for (const r of runs) {
      const before = r.startedAt.getTime() < h.start;
      const after = r.endedAt === null || r.endedAt.getTime() > h.end;
      gone.push({ start: Math.max(r.startedAt.getTime(), h.start), end: r.endedAt ? Math.min(r.endedAt.getTime(), h.end) : h.end });
      if (before) {
        await db.update(timerRuns).set({ endedAt: from }).where(eq(timerRuns.id, r.id));
        if (after) await db.insert(timerRuns).values({ ...t, startedAt: to, endedAt: r.endedAt });
      } else if (after) await db.update(timerRuns).set({ startedAt: to }).where(eq(timerRuns.id, r.id));
      else await db.delete(timerRuns).where(eq(timerRuns.id, r.id));
    }
  }
  return gone;
}

/** What the other timers gave up to an interval picked: seconds and the pieces of their runs, by timer. */
export type Ceded = Record<string, { ref: TimerRef; seconds: number; pieces: { start: number; end: number }[] }>;

/**
 * An interval the user picked is its timer's whole: the other timers' runs
 * not logged yet are cut out of `within` (its stretches beside them in the
 * interval; they keep the rest). What each one gave up, to give back with
 * `uncedeRuns` if the log fails.
 */
export async function cedeRuns(db: Db | Tx, t: TimerRef, within: { start: number; end: number }[]): Promise<Ceded> {
  const others = sql`NOT (${timerRuns.connectionId} = ${t.connectionId} AND ${timerRuns.issueKey} = ${t.issueKey})`;
  const overlapping = (from: Date, to: Date) =>
    db.select().from(timerRuns).where(and(eq(timerRuns.userId, t.userId), unlogged, lt(timerRuns.startedAt, to), or(isNull(timerRuns.endedAt), gt(timerRuns.endedAt, from)), others));
  const ceded: Ceded = {};
  for (const w of within) {
    const from = new Date(w.start);
    const to = new Date(w.end);
    const runs = await overlapping(from, to);
    const part = cededOf(
      timerId(t.connectionId, t.issueKey),
      runs.map((r) => ({ timer: timerId(r.connectionId, r.issueKey), start: r.startedAt.getTime(), end: (r.endedAt ?? to).getTime(), logged: false })),
      [w],
    );
    for (const r of runs) {
      const ref = { userId: r.userId, connectionId: r.connectionId, issueKey: r.issueKey };
      const key = timerId(r.connectionId, r.issueKey);
      const entry = (ceded[key] ??= { ref, seconds: 0, pieces: [] });
      entry.pieces.push({ start: Math.max(r.startedAt.getTime(), w.start), end: Math.min((r.endedAt ?? to).getTime(), w.end) });
      const before = r.startedAt.getTime() < from.getTime();
      const after = r.endedAt === null || r.endedAt.getTime() > to.getTime();
      if (!before && !after) await db.delete(timerRuns).where(eq(timerRuns.id, r.id));
      else if (before) {
        await db.update(timerRuns).set({ endedAt: from }).where(eq(timerRuns.id, r.id));
        if (after) await db.insert(timerRuns).values({ ...ref, startedAt: to, endedAt: r.endedAt });
      } else await db.update(timerRuns).set({ startedAt: to }).where(eq(timerRuns.id, r.id));
    }
    for (const [k, s] of Object.entries(part)) ceded[k].seconds += s;
  }
  return ceded;
}

/**
 * Gives a timer back the pieces of its runs `cedeRuns` took, as runs not
 * logged yet, closed (never reopening a run), joined to a run not logged
 * yet that ends or starts where a piece does.
 */
export async function uncedeRuns(db: Db | Tx, ref: TimerRef, pieces: { start: number; end: number }[]) {
  for (const p of pieces) {
    const start = new Date(p.start);
    const end = new Date(p.end);
    const [before] = await db.select().from(timerRuns).where(and(runsOf(ref), unlogged, eq(timerRuns.endedAt, start))).limit(1);
    const [after] = await db.select().from(timerRuns).where(and(runsOf(ref), unlogged, eq(timerRuns.startedAt, end))).limit(1);
    if (before && after) {
      await db.delete(timerRuns).where(eq(timerRuns.id, after.id));
      await db.update(timerRuns).set({ endedAt: after.endedAt }).where(eq(timerRuns.id, before.id));
    } else if (before) await db.update(timerRuns).set({ endedAt: end }).where(eq(timerRuns.id, before.id));
    else if (after) await db.update(timerRuns).set({ startedAt: start }).where(eq(timerRuns.id, after.id));
    else await db.insert(timerRuns).values({ ...ref, startedAt: start, endedAt: end });
  }
}

/** Puts back what `consumeRuns` (and the shares written with it, the runs dropped with it) changed. */
export async function unconsumeRuns(db: Db | Tx, c: Consumed) {
  if (c.added.length) await db.delete(timerRuns).where(inArray(timerRuns.id, c.added));
  if (c.shares.length) await db.delete(timerShares).where(inArray(timerShares.id, c.shares));
  for (const r of c.restore) await db.update(timerRuns).set({ startedAt: r.startedAt, endedAt: r.endedAt, loggedAt: r.loggedAt }).where(eq(timerRuns.id, r.id));
  if (c.dropped.length) await db.insert(timerRuns).values(c.dropped);
}

/** The shares a log took, one per stretch (bp: basis points). */
export async function recordShares(db: Db | Tx, t: TimerRef, shares: { start: number; end: number; bp: number }[]): Promise<number[]> {
  if (shares.length === 0) return [];
  const rows = await db
    .insert(timerShares)
    .values(shares.map((s) => ({ ...t, startedAt: new Date(s.start), endedAt: new Date(s.end), shareBp: Math.round(s.bp) })))
    .returning({ id: timerShares.id });
  return rows.map((r) => r.id);
}

/**
 * Everything a split of the timer needs: its runs not logged, and every run
 * and share of the user over their span (runs still open end at `now`).
 */
export async function splitInputs(db: Db | Tx, t: TimerRef, now: Date): Promise<{ runs: SplitRun[]; shares: SplitShare[] }> {
  return (await splitInputsOf(db, t.userId, [t], now)).get(timerId(t.connectionId, t.issueKey)) ?? { runs: [], shares: [] };
}

type RunRow = typeof timerRuns.$inferSelect;
type ShareRow = typeof timerShares.$inferSelect;
type SplitRead = { runs: SplitRun[]; shares: SplitShare[] };

/** The holes cut in each of the user's timers, by timer: time it did not run, for its own log and for the ones beside it. */
type Holes = Map<string, Interval[]>;

const splitRows = (runs: RunRow[], shares: ShareRow[], now: Date, holes: Holes): SplitRead => ({
  runs: runs.flatMap((r) => {
    const timer = timerId(r.connectionId, r.issueKey);
    const run = { timer, start: r.startedAt.getTime(), end: Math.max(r.startedAt.getTime(), (r.endedAt ?? now).getTime()), logged: r.loggedAt !== null };
    // A run logged has its holes out of it already (punchRuns).
    const cut = run.logged ? undefined : holes.get(timer);
    return cut ? without([run], cut).map((x) => ({ ...run, start: x.start, end: x.end })) : [run];
  }),
  shares: shares.map((s) => ({ timer: timerId(s.connectionId, s.issueKey), start: s.startedAt.getTime(), end: s.endedAt.getTime(), bp: s.shareBp })),
});

/**
 * `splitInputs` for all of the user's timers at once (their list): the same
 * answer per timer, in a fixed number of reads. One read for every unlogged
 * run, one each for the runs and shares over the span they all cover; each
 * timer then takes its own window from those, by the same tests as above.
 */
export async function splitInputsOf(db: Db | Tx, userId: number, timers: Omit<TimerRef, "userId">[], now: Date): Promise<Map<string, SplitRead>> {
  const out = new Map<string, SplitRead>();
  const keyOf = (r: { connectionId: number; issueKey: string }) => timerId(r.connectionId, r.issueKey);
  for (const t of timers) out.set(keyOf(t), { runs: [], shares: [] });
  if (timers.length === 0) return out;
  const unloggedRuns = await db.select().from(timerRuns).where(and(eq(timerRuns.userId, userId), unlogged));
  const windows = new Map<string, { from: number; to: number }>();
  for (const r of unloggedRuns) {
    const key = keyOf(r);
    if (!out.has(key)) continue;
    const w = windows.get(key);
    windows.set(key, {
      from: Math.min(w?.from ?? Infinity, r.startedAt.getTime()),
      to: Math.max(w?.to ?? -Infinity, (r.endedAt ?? now).getTime()),
    });
  }
  if (windows.size === 0) return out;
  const from = Math.min(...[...windows.values()].map((w) => w.from));
  const to = Math.max(...[...windows.values()].map((w) => w.to));
  const [cut, runs, shares] = await Promise.all([
    db.select({ connectionId: timerRows.connectionId, issueKey: timerRows.issueKey, cuts: timerRows.cuts }).from(timerRows).where(and(eq(timerRows.userId, userId), ne(timerRows.cuts, "[]"))),
    db
      .select()
      .from(timerRuns)
      .where(and(eq(timerRuns.userId, userId), lt(timerRuns.startedAt, new Date(to)), or(isNull(timerRuns.endedAt), gt(timerRuns.endedAt, new Date(from))))),
    db
      .select()
      .from(timerShares)
      .where(and(eq(timerShares.userId, userId), lt(timerShares.startedAt, new Date(to)), gt(timerShares.endedAt, new Date(from)))),
  ]);
  const holes: Holes = new Map(cut.map((r) => [keyOf(r), intervalsOf(parseCuts(r.cuts))]));
  for (const [key, w] of windows) {
    out.set(
      key,
      splitRows(
        runs.filter((r) => r.startedAt.getTime() < w.to && (r.endedAt === null || r.endedAt.getTime() > w.from)),
        shares.filter((x) => x.startedAt.getTime() < w.to && x.endedAt.getTime() > w.from),
        now,
        holes,
      ),
    );
  }
  return out;
}

const KEEP_MS = 30 * 24 * 3600_000;

/** Every user's runs and shares logged a month ago: no log left to share them with (daily). */
export async function pruneOldRuns(db: Db | Tx, now: Date) {
  const old = now.getTime() - KEEP_MS;
  await db.execute(sql`DELETE FROM timer_runs WHERE logged_at < ${old}`);
  await db.execute(sql`DELETE FROM timer_shares WHERE created_at < ${old}`);
}

/**
 * Forgets what no split needs any more: runs of timers that are gone without
 * a log, logged runs and shares no unlogged run of another timer meets, and
 * anything logged a month ago.
 */
export async function pruneRuns(db: Db | Tx, userId: number, now: Date) {
  const at = now.getTime();
  const old = at - KEEP_MS;
  await db.execute(sql`
    DELETE FROM timer_runs r
    WHERE r.user_id = ${userId} AND r.logged_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM timers t WHERE t.user_id = r.user_id AND t.connection_id = r.connection_id AND t.issue_key = r.issue_key)`);
  await db.execute(sql`
    DELETE FROM timer_runs r
    WHERE r.user_id = ${userId} AND r.logged_at IS NOT NULL
      AND (r.logged_at < ${old} OR NOT EXISTS (
        SELECT 1 FROM timer_runs o
        WHERE o.user_id = r.user_id AND o.logged_at IS NULL
          AND NOT (o.connection_id = r.connection_id AND o.issue_key = r.issue_key)
          AND o.started_at < coalesce(r.ended_at, ${at}) AND coalesce(o.ended_at, ${at}) > r.started_at))`);
  await db.execute(sql`
    DELETE FROM timer_shares s
    WHERE s.user_id = ${userId}
      AND (s.created_at < ${old} OR NOT EXISTS (
        SELECT 1 FROM timer_runs o
        WHERE o.user_id = s.user_id AND o.logged_at IS NULL
          AND NOT (o.connection_id = s.connection_id AND o.issue_key = s.issue_key)
          AND o.started_at < s.ended_at AND coalesce(o.ended_at, ${at}) > s.started_at))`);
}
