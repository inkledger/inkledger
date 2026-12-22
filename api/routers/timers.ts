import { z } from "zod";
import { and, eq, gte, lt, ne } from "drizzle-orm";
import { sql } from "drizzle-orm";
import superjson from "superjson";
import { TRPCError } from "@trpc/server";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb, type Tx } from "../queries/connection";
import { issueAt } from "../queries/issueAt";
import { agentTracking, connections, issues, timerOps, timers, todos, worklogs, type Timer } from "@db/schema";
import { issueKeyInput } from "../lib/inputs";
import { issueConnection } from "../providers/connections";
import { publish } from "../lib/userEvents";
import { askTimerLogIn, endTimerLogIn, openTimerLogIn, refreshTimerLogIn, told } from "../decisions/store";
import type { Decision } from "@db/schema";
import { TimerConflictError } from "../lib/timerConflict";
import { TIMER_LEASE_MS, isAgentDevice } from "@contracts/timerLock";
import { deviceLabel } from "@contracts/device";
import { dayKey, hhmm, minuteSpan, onMinute, roundToMinute, startOfDay, stopSpan } from "@contracts/time";
import { assertNoOverlap } from "../queries/overlap";
import { withWriteLease } from "../queries/writeLease";
import { endLinkedSessionOf, endSession, linkedTo, trimSession } from "../queries/todoSessions";
import { cedeRuns, closeRun, consumeRuns, uncedeRuns, discardRuns, dropRuns, openRun, pruneOldRuns, ranOf, pruneRuns, recordShares, renameRuns, splitInputs, splitInputsOf, trimRuns, unconsumeRuns, type TimerRef } from "../queries/timerRuns";
import { cutTimer, netSeconds, rawSeconds, recut, relogUpTo, saveCuts, settleCuts, storedCuts, unsettleCuts } from "../queries/timerCuts";
import { cutSeconds, intervalsOf, MAX_CUTS, parseCuts, piecesOf, recutTo, secondsOf, type Interval } from "@contracts/timerCuts";
import { clipStretches, FULL_BP, groupKey, ownSeconds, splitOf, stretchesOf, timerId, type SplitRun } from "@contracts/timerSplit";
import { getSettings } from "./settings";
import { liveSplits, renameActivity, runsBefore, trimActivity } from "../agent/activity";
import { leftWithNothing, switchEarliest } from "@contracts/timerSwitch";
import { t as tr } from "@contracts/i18n";

/** The issue's connection, when a key lives on two. */
const connectionInput = z.number().int().positive().optional();

/**
 * What every timer action may carry: the epoch the page last saw (an action
 * on an older view is refused, `moved`), an id that makes a retry answer the
 * first result (`opId`), and `force` to take over from another device.
 */
const control = {
  epoch: z.number().int().nonnegative().optional(),
  opId: z.string().min(8).max(64).optional(),
  force: z.boolean().optional(),
};

/** Elapsed seconds for a timer at a given instant (a running one's run cut there), its holes left out: what is still to log. */
export function elapsedSeconds(t: Timer, now: Date = new Date()): number {
  return netSeconds(t, now);
}

export { roundToMinute };

type Db = ReturnType<typeof getDb>;

/**
 * Timer writes one at a time per user, under the same lock as `start`: a
 * read-then-write (stop, trim, a log consuming the time) can't interleave
 * with another one and resurrect or lose time. The lock is the database's,
 * so it holds across processes too.
 */
export function withTimerLock<T>(userId: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${userId})`);
    return fn(tx);
  });
}

/** A timer by its issue, on the issue's connection. */
const timerOf = (userId: number, connectionId: number, issueKey: string) =>
  and(eq(timers.userId, userId), eq(timers.connectionId, connectionId), eq(timers.issueKey, issueKey));

/** A timer as its runs know it. */
const refOf = (t: { userId: number; connectionId: number; issueKey: string }): TimerRef => ({ userId: t.userId, connectionId: t.connectionId, issueKey: t.issueKey });

/** Who acts: the user, the device (x-device-id) and how that device is named. */
export type Who = { userId: number; device: string | undefined; client?: string; label: string };

export function whoOf(ctx: { user: { id: number }; deviceId?: string; clientId?: string; req: Request }, label?: string): Who {
  const named = label?.trim().slice(0, 60);
  return { userId: ctx.user.id, device: ctx.deviceId, client: ctx.clientId, label: named || deviceLabel(ctx.req.headers.get("user-agent")) };
}

/** A running timer whose owner still renews its lease. */
export const leaseLive = (t: Timer, now: Date) => t.state === "running" && !!t.ownerDevice && !!t.leaseUntil && t.leaseUntil.getTime() > now.getTime();

/**
 * Another device controls this running timer right now. A coding agent's timer
 * is never held from the user's own devices: they pause, stop or switch it as
 * their own (it stays the agent's); only another agent session must take it over.
 */
export const heldElsewhere = (t: Timer, w: Who, now: Date) =>
  leaseLive(t, now) && t.ownerDevice !== w.device && !(isAgentDevice(t.ownerDevice) && !isAgentDevice(w.device));

/** A coding agent controls this running timer right now (its session is active). */
export const heldByAgent = (t: Timer, now: Date) => leaseLive(t, now) && isAgentDevice(t.ownerDevice);

/** The timer as owned by `w` from now (no device: nobody owns it, nothing to lock). */
const ownedBy = (w: Who, now: Date) =>
  w.device
    ? { ownerDevice: w.device, ownerLabel: w.label, leaseUntil: new Date(now.getTime() + TIMER_LEASE_MS) }
    : { ownerDevice: null, ownerLabel: "", leaseUntil: null };

const released = { ownerDevice: null, ownerLabel: "", leaseUntil: null };

export function refuse(reason: "held" | "moved", t: Timer): never {
  throw new TRPCError({
    code: "CONFLICT",
    message:
      reason === "held"
        ? tr("server.timers.held", { device: t.ownerLabel || tr("server.timers.anotherDevice"), key: t.issueKey })
        : tr("server.timers.moved", { key: t.issueKey }),
    cause: new TimerConflictError({
      reason,
      issueKey: t.issueKey,
      connectionId: t.connectionId,
      ownerLabel: t.ownerLabel,
      since: t.startedAt.getTime(),
      epoch: t.epoch,
    }),
  });
}

/**
 * The checks every action on a timer passes: another device holding it (unless
 * taking over), and a page acting on an older view of it.
 */
function mayAct(t: Timer, w: Who, now: Date, input: { epoch?: number; force?: boolean }) {
  if (heldElsewhere(t, w, now) && !input.force) refuse("held", t);
  if (input.epoch !== undefined && input.epoch !== t.epoch && t.state === "running" && !input.force) refuse("moved", t);
}

/**
 * Runs an action once per `opId`: a retry (lost answer, double click,
 * automatic retry) gets the first result back instead of acting again.
 */
async function once<T>(tx: Tx, userId: number, opId: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!opId) return run();
  const [done] = await tx
    .select({ result: timerOps.result })
    .from(timerOps)
    .where(and(eq(timerOps.userId, userId), eq(timerOps.opId, opId)));
  if (done) return superjson.parse<T>(done.result);
  const result = await run();
  await tx.insert(timerOps).values({ userId, opId, result: superjson.stringify(result) });
  return result;
}

/** Decisions a timer write changed, told once it is committed. */
export type Decided = (d: Decision | null) => void;

/** A timer action under the user's lock, then everyone's pages told (the timer's new epoch, the decisions it changed). */
export async function act<T extends { epoch: number }>(userId: number, opId: string | undefined, fn: (tx: Tx, decided: Decided) => Promise<T>, origin?: string): Promise<T> {
  const changed: Decision[] = [];
  const r = await withTimerLock(userId, (tx) => once(tx, userId, opId, () => fn(tx, (d) => d && changed.push(d))));
  publish(userId, { type: "timers", epoch: r.epoch }, origin);
  for (const d of changed) told(userId, d, origin);
  return r;
}

/** The highest epoch among the user's timers (what a page last saw of them). */
export async function epochOf(tx: Tx | Db, userId: number): Promise<number> {
  const [r] = await tx
    .select({ e: sql<number>`coalesce(max(${timers.epoch}), 0)`.mapWith(Number) })
    .from(timers)
    .where(eq(timers.userId, userId));
  return r?.e ?? 0;
}

/** The row of timer_ops that keeps a user's epoch floor (shorter than any op id a client may send). */
const EPOCH_FLOOR = "epoch";

/** A timer row gone at `epoch`: a page may still hold it, so the timers made from now on start above. */
async function keepEpochFloor(db: Db | Tx, userId: number, epoch: number) {
  await db
    .insert(timerOps)
    .values({ userId, opId: EPOCH_FLOOR, result: String(epoch) })
    .onConflictDoUpdate({ target: [timerOps.userId, timerOps.opId], set: { result: sql`greatest(${timerOps.result}::bigint, excluded.result::bigint)::text` } });
}

/** The epoch a new timer starts at: above every timer the user has or had. */
async function nextEpoch(tx: Tx, userId: number): Promise<number> {
  const [floor] = await tx
    .select({ e: timerOps.result })
    .from(timerOps)
    .where(and(eq(timerOps.userId, userId), eq(timerOps.opId, EPOCH_FLOOR)));
  return Math.max(await epochOf(tx, userId), Number(floor?.e ?? 0)) + 1;
}

/** Remove the (stopped) timer of an issue once its time has been logged. */
async function clearPausedTimer(db: Db | Tx, userId: number, connectionId: number, issueKey: string) {
  const gone = await db.delete(timers).where(and(timerOf(userId, connectionId, issueKey), eq(timers.state, "paused"))).returning({ epoch: timers.epoch });
  if (gone.length === 0) return;
  await keepEpochFloor(db, userId, gone[0].epoch + 1);
  await forgetTracking(db, { userId, connectionId, issueKey });
}

/** The coding-agent sessions following a timer (agent_tracking, api/agent/timers.ts). */
export const trackingOf = (ref: TimerRef) =>
  and(eq(agentTracking.userId, ref.userId), eq(agentTracking.connectionId, ref.connectionId), eq(agentTracking.issueKey, ref.issueKey));

/** A timer gone (logged, discarded, dropped by a switch): the sessions that followed it stop following it. */
async function forgetTracking(db: Db | Tx, ref: TimerRef) {
  await db.delete(agentTracking).where(trackingOf(ref));
}

/**
 * A timer moved to another issue (by the user, or its key renamed on the tracker): the sessions
 * that followed it follow it there. A session that already followed the new issue keeps its row.
 */
export async function renameTracking(db: Db | Tx, userId: number, from: Omit<TimerRef, "userId">, to: Omit<TimerRef, "userId">) {
  await db.execute(sql`
    delete from agent_tracking a
    where a.user_id = ${userId} and a.connection_id = ${from.connectionId} and a.issue_key = ${from.issueKey}
      and exists (select 1 from agent_tracking b where b.user_id = a.user_id and b.connection_id = ${to.connectionId} and b.issue_key = ${to.issueKey} and b.session_id = a.session_id)`);
  await db.update(agentTracking).set({ connectionId: to.connectionId, issueKey: to.issueKey }).where(trackingOf({ userId, ...from }));
}

/** Tracking rows no timer backs any more (a timer gone another way): dropped (one user's, or everyone's). */
export async function dropStaleTracking(db: Db | Tx, userId?: number) {
  await db.execute(sql`
    delete from agent_tracking a
    where ${userId === undefined ? sql`true` : sql`a.user_id = ${userId}`}
      and not exists (select 1 from timers t where t.user_id = a.user_id and t.connection_id = a.connection_id and t.issue_key = a.issue_key)`);
}

/** Less than this left on a stopped timer once logged is rounding (whole minutes), never kept. */
const MIN_LEFT_SECONDS = 60;

/**
 * A log's shares of the time its timer ran with others: by the others it ran
 * with, in basis points. `window`: the interval the user picked, the log's
 * part of the timer (else all of it up to `until`).
 */
export type ClaimSplit = { until: Date; shares: { with: string[]; bp: number }[]; window?: { from: Date; to: Date } };

/**
 * Takes `seconds` of a timer for a worklog, before the worklog is written,
 * under the lock: two devices logging the same timer at once can't both get
 * it (the second finds it gone: `null`). A stopped timer goes once logged:
 * a shorter log drops the rest, unless `keepRest` keeps it paused to log
 * later (less than a minute left is rounding, not time: it goes anyway). One
 * running keeps running with the time removed. `undo` puts it back, all of
 * it, if the worklog then fails.
 *
 * With `split` (it ran beside other timers), the log takes all the time the
 * timer counted up to `until`, though it logs less: the rest of the time it
 * shared is the others' part. Its shares are recorded, so the others' logs
 * default to what is left. With the split's `window` (an interval the user
 * picked), only the time the timer ran in it, and all of it: the time the
 * others ran there is no longer theirs (their runs and counts lose it); the
 * rest of this timer is dropped (its runs too, as a discarded timer's) or
 * kept with `keepRest`, its runs still to be logged.
 *
 * Holes cut in the timer (contracts/timerCuts.ts) are settled here: those in
 * the time the log takes go for good, those in the rest stay on it. `parts`:
 * the pieces the log writes, in order; when they leave the holes out, an
 * `undo` from a piece's start keeps what was logged before it and gives the
 * timer back the rest of its time, with the rest of its holes.
 */
export async function claimTimerSeconds(
  userId: number,
  issueKey: string,
  seconds: number,
  connectionId?: number,
  now: Date = new Date(),
  o: { split?: ClaimSplit; keepRest?: boolean; epoch?: number; parts?: readonly { started: Date; seconds: number }[] } = {},
): Promise<{ undo: (back?: number, from?: Date) => Promise<void> } | null> {
  const { split } = o;
  const conn = await issueConnection(userId, issueKey, connectionId);
  const ref: TimerRef = { userId, connectionId: conn.id, issueKey };
  let ended: Decision | null = null;
  const othersEnded: (Decision | null)[] = [];
  // The others' timers changed too: what is published is the newest of them all.
  let othersEpoch = 0;
  const claimed = await withTimerLock(userId, async (tx) => {
    const [t] = await tx.select().from(timers).where(timerOf(userId, conn.id, issueKey)).limit(1);
    if (!t) return null;
    // The page logged the timer as it saw it: changed since (another device logged it), not again.
    if (o.epoch !== undefined && t.epoch !== o.epoch) return null;
    // What earlier logs left behind goes first (never what this one may have to put back).
    await pruneRuns(tx, userId, now);
    const until = split && split.until.getTime() < now.getTime() ? split.until : now;
    const window = split?.window && { from: split.window.from, to: new Date(Math.min(split.window.to.getTime(), until.getTime())) };
    // The shares come from the runs as the database has them, never from the page's seconds.
    let sharesTaken: { start: number; end: number; bp: number }[] = [];
    let windowSeconds = 0;
    // An interval's stretches beside the others: where their time becomes this timer's.
    let within: { start: number; end: number }[] = [];
    if (split) {
      const read = await splitInputs(tx, ref, until);
      const runs: SplitRun[] = read.runs.filter((r) => r.start < until.getTime()).map((r) => ({ ...r, end: Math.min(r.end, until.getTime()) }));
      const id = timerId(conn.id, issueKey);
      const given = Object.fromEntries(split.shares.map((x) => [groupKey(x.with), x.bp]));
      const all = stretchesOf(id, runs, read.shares);
      const mine = window ? clipStretches(all, { from: window.from.getTime(), to: window.to.getTime() }) : all;
      windowSeconds = Math.round(ownSeconds(mine));
      if (window) within = mine.stretches.map((x) => ({ start: x.start, end: x.end }));
      // An interval picked is all this timer's: its share there is the whole time.
      sharesTaken = mine.stretches.map((x) => ({ start: x.start, end: x.end, bp: window ? FULL_BP : (given[groupKey(x.others)] ?? x.defaultBp) }));
    }
    // An interval with none of the timer's time: nothing of it to log (the page refuses it too).
    if (window && windowSeconds <= 0) throw new TRPCError({ code: "BAD_REQUEST", message: tr("server.worklogs.emptyWindow") });
    // Its holes in the time this log takes are settled: out of its runs and its count for good.
    const settled = await settleCuts(tx, t, window ? window.from.getTime() : -Infinity, window ? window.to.getTime() : split ? until.getTime() : Infinity, now);
    const counted = (at: Date) => Math.max(0, rawSeconds(t, at) - settled.seconds);
    const restCuts = cutSeconds(settled.rest);
    // A log of an interval takes what the timer ran in it; any other split log all it counted.
    const taken = window ? windowSeconds : split ? counted(until) : seconds;
    let dropped = false;
    // What the timer really loses: a log may ask for more than it counted (never below zero).
    let removed: number;
    if (t.state !== "running") {
      const left = counted(now) - taken;
      // Kept as the page offered it: a rest that shows as a minute or more once rounded.
      if (o.keepRest && Math.round((left - restCuts) / 60) * 60 >= MIN_LEFT_SECONDS) {
        await tx.update(timers).set({ accumulatedSeconds: left, cuts: storedCuts(settled.rest), updatedAt: now, epoch: t.epoch + 1 }).where(eq(timers.id, t.id));
        removed = taken;
      } else {
        await clearPausedTimer(tx, userId, conn.id, issueKey);
        removed = counted(now);
        dropped = true;
      }
      // Logged another way (not by answering it): the open question to log it ends.
      ended = await endTimerLogIn(tx, userId, conn.id, issueKey, "logged", { label: "" });
    } else {
      const before = counted(now);
      const after = Math.max(0, before - taken);
      removed = before - after;
      await tx.update(timers).set({ accumulatedSeconds: after, cuts: storedCuts(settled.rest), startedAt: now, updatedAt: now, epoch: t.epoch + 1 }).where(eq(timers.id, t.id));
    }
    // A running timer's run is cut at `until`: what it ran since is still to log (and, of an interval, what it ran outside it).
    const consumed = window ? await consumeRuns(tx, ref, window.to, now, window.from) : await consumeRuns(tx, ref, until, now);
    // Gone with the rest of its time dropped: the runs outside the interval go, as a discarded timer's.
    if (window && dropped) await dropRuns(tx, ref, consumed);
    consumed.shares = await recordShares(tx, ref, sharesTaken);
    // The others' time in the interval goes from their runs and their counts; one left with nothing to log goes.
    const othersCeded: OtherCeded[] = [];
    if (window) {
      const ceded = await cedeRuns(tx, ref, within);
      for (const { ref: oref, seconds: secs, pieces } of Object.values(ceded)) {
        const [o] = await tx.select().from(timers).where(timerOf(userId, oref.connectionId, oref.issueKey)).limit(1);
        // Runs of a timer already gone (pruned soon): nothing to count.
        if (!o) continue;
        othersEpoch = Math.max(othersEpoch, o.epoch + 1);
        const lose = Math.round(secs);
        const one: OtherCeded = { ref: oref, id: o.id, seconds: lose, pieces, cuts: o.cuts, gone: null };
        othersCeded.push(one);
        if (o.state === "running") {
          // From what it counted before its current run first, then from that run's start.
          const fromCount = Math.min(o.accumulatedSeconds, lose);
          const startedAt = new Date(Math.min(now.getTime(), o.startedAt.getTime() + (lose - fromCount) * 1000));
          await tx.update(timers).set({ accumulatedSeconds: o.accumulatedSeconds - fromCount, startedAt, updatedAt: now, epoch: o.epoch + 1 }).where(eq(timers.id, o.id));
        } else if (Math.round((o.accumulatedSeconds - lose - cutSeconds(await cutsLeft(tx, o, now))) / 60) * 60 >= MIN_LEFT_SECONDS) {
          await tx.update(timers).set({ accumulatedSeconds: o.accumulatedSeconds - lose, updatedAt: now, epoch: o.epoch + 1 }).where(eq(timers.id, o.id));
        } else {
          await clearPausedTimer(tx, userId, o.connectionId, o.issueKey);
          const asked = await endTimerLogIn(tx, userId, o.connectionId, o.issueKey, "logged", { label: "" });
          othersEnded.push(asked);
          one.gone = { row: o, asked: asked !== null };
        }
        // Its holes in the interval went with that time.
        if (o.cuts !== "[]" && !one.gone) await tx.update(timers).set({ cuts: storedCuts(await cutsLeft(tx, o, now)) }).where(eq(timers.id, o.id));
      }
    }
    return { t, taken, removed, consumed, othersCeded, settled, sharesTaken };
  });
  if (!claimed) return null;
  const { t: was, taken, removed, consumed, othersCeded, settled, sharesTaken } = claimed;
  // The log writes the timer's own pieces, its holes left out (a time typed by hand is one block over them).
  const parts: Interval[] = (o.parts ?? []).map((p) => ({ start: p.started.getTime(), end: p.started.getTime() + p.seconds * 1000 }));
  const byPieces = settled.was.length > 0 && parts.length > 1 && parts.every((p) => secondsOf(intervalsOf(settled.was).flatMap((c) => overlapOf(p, c))) < 60);
  publish(userId, { type: "timers", epoch: Math.max(was.epoch + 1, othersEpoch) });
  if (ended) told(userId, ended);
  for (const d of othersEnded) if (d) told(userId, d);
  return {
    /** Put back `back` seconds (all of them by default; less when part of the time was logged, `from` where the first piece not logged begins). */
    undo: async (back: number = seconds, from?: Date) => {
      if (back < seconds && from && byPieces) return undoFrom(from);
      // A split log takes more than it logs: what goes back is that much of what it took.
      const returned = split ? Math.round((back / Math.max(1, seconds)) * taken) : back;
      const logged = taken - returned;
      // Back goes what the timer lost and wasn't logged: never more than it lost (a log
      // asking for more than the timer counted took only what it had).
      const putBack = Math.max(0, removed - logged);
      const asked: Decision[] = [];
      const epoch = await withTimerLock(userId, async (tx) => {
        const [t] = await tx.select().from(timers).where(timerOf(userId, conn.id, issueKey)).limit(1);
        // Nothing logged: its holes come back with their time. Part of it logged as one block over them: they are settled.
        const nothing = returned >= taken;
        let row: Timer;
        if (!t) {
          const kept = nothing ? was.accumulatedSeconds : was.accumulatedSeconds - settled.seconds;
          [row] = await tx
            .insert(timers)
            .values({
              ...was,
              id: undefined,
              accumulatedSeconds: Math.max(0, kept - logged),
              ...(nothing ? {} : { cuts: storedCuts(settled.rest) }),
              epoch: was.epoch + 2,
              updatedAt: new Date(),
            })
            .returning();
        } else {
          [row] = await tx
            .update(timers)
            .set({ accumulatedSeconds: t.accumulatedSeconds + putBack + (nothing ? settled.seconds : 0), epoch: t.epoch + 1, updatedAt: new Date() })
            .where(eq(timers.id, t.id))
            .returning();
        }
        // Nothing logged: the runs and shares are as they were, and the others get back what they gave up.
        if (nothing) {
          await unconsumeRuns(tx, consumed);
          await unsettleCuts(tx, ref, settled);
          if (t && settled.was.length > 0) {
            const cuts = await recut(tx, row, [...parseCuts(t.cuts), ...settled.was], new Date());
            [row] = await tx.update(timers).set({ cuts: storedCuts(cuts) }).where(eq(timers.id, row.id)).returning();
          }
          for (const o of othersCeded) asked.push(...(await giveBack(tx, userId, o)));
        } else asked.push(...(await askedAgain(tx, row)));
        return Math.max(was.epoch + 2, othersCeded.length ? await epochOf(tx, userId) : 0);
      });
      publish(userId, { type: "timers", epoch });
      for (const d of asked) told(userId, d);
    },
  };

  /** The pieces before `from` are logged, the rest is not: the timer back with what it ran from there, and the holes in it. */
  async function undoFrom(from: Date) {
    const now = new Date();
    const { epoch, asked } = await withTimerLock(userId, async (tx) => {
      await unconsumeRuns(tx, consumed);
      await unsettleCuts(tx, ref, settled);
      const [t] = await tx.select().from(timers).where(timerOf(userId, conn.id, issueKey)).limit(1);
      const row = t ?? (await tx.insert(timers).values({ ...was, id: undefined, epoch: was.epoch + 1, updatedAt: now }).returning())[0];
      const holes = t ? [...parseCuts(t.cuts), ...settled.was] : settled.was;
      const left = await relogUpTo(tx, row, holes, from, now);
      const at = from.getTime();
      await recordShares(tx, ref, sharesTaken.flatMap((s) => (s.start < at ? [{ ...s, end: Math.min(s.end, at) }] : [])));
      const [saved] = await tx
        .update(timers)
        .set({ accumulatedSeconds: left.accumulatedSeconds, cuts: storedCuts(left.cuts), epoch: row.epoch + 1, updatedAt: now })
        .where(eq(timers.id, row.id))
        .returning();
      return { epoch: saved.epoch, asked: await askedAgain(tx, saved) };
    });
    publish(userId, { type: "timers", epoch });
    for (const d of asked) told(userId, d);
  }
}

/** A log that wrote only part of its time: the question it answers, if any, asks for what is left. */
async function askedAgain(tx: Tx, t: Timer): Promise<Decision[]> {
  if (t.state === "running") return [];
  const d = await refreshTimerLogIn(tx, t);
  return d ? [d] : [];
}

const overlapOf = (a: Interval, b: Interval): Interval[] => {
  const x = { start: Math.max(a.start, b.start), end: Math.min(a.end, b.end) };
  return x.end > x.start ? [x] : [];
};

/** An other timer's holes once an interval took some of its runs. */
const cutsLeft = async (tx: Tx, o: Timer, now: Date) => (o.cuts === "[]" ? [] : recutTo(parseCuts(o.cuts), await ranOf(tx, refOf(o), now)));

/** What an other timer gave up to an interval picked, to give back if the log fails. */
type OtherCeded = {
  ref: TimerRef;
  /** The timer as it was then (a log or a discard since, and it is another timer or none) */
  id: number;
  seconds: number;
  pieces: { start: number; end: number }[];
  /** Its holes then, as its row had them */
  cuts: string;
  /** Left with nothing, it went: as it was, and whether its question to log it was open */
  gone: { row: Timer; asked: boolean } | null;
};

/**
 * Gives an other timer back what an interval took, relative to the timer as
 * it is now: its seconds added to its count, the pieces of its runs as runs
 * not logged yet. One logged or discarded since (gone, or another timer now)
 * gets nothing back: that time is lost to it, never counted twice. One the
 * interval took whole comes back as it was, its question asked again, unless
 * its issue has a timer again.
 */
async function giveBack(tx: Tx, userId: number, o: OtherCeded): Promise<Decision[]> {
  const [current] = await tx.select().from(timers).where(timerOf(userId, o.ref.connectionId, o.ref.issueKey)).limit(1);
  if (current) {
    if (current.id !== o.id) return [];
    await tx.update(timers).set({ accumulatedSeconds: current.accumulatedSeconds + o.seconds, epoch: current.epoch + 1, updatedAt: new Date() }).where(eq(timers.id, current.id));
    await uncedeRuns(tx, o.ref, o.pieces);
    const holes = [...parseCuts(current.cuts), ...parseCuts(o.cuts)];
    if (holes.length > 0) await tx.update(timers).set({ cuts: storedCuts(recutTo(holes, await ranOf(tx, o.ref, new Date()))) }).where(eq(timers.id, current.id));
    return [];
  }
  if (!o.gone) return [];
  const [back] = await tx.insert(timers).values({ ...o.gone.row, id: undefined, epoch: o.gone.row.epoch + 2, updatedAt: new Date() }).returning();
  await uncedeRuns(tx, o.ref, o.pieces);
  return o.gone.asked ? [await askTimerLogIn(tx, back, { label: "" })] : [];
}

/**
 * Pauses a running timer: its owner lets go, everyone's view moves on. The
 * TODO worked on with it (a linked stretch) stops there too, and its run ends.
 * `at`: where its time ends, when not now (never before its stretch began).
 */
export async function pauseTimer(db: Db | Tx, t: Timer, now: Date, at: Date = now): Promise<number> {
  const epoch = t.epoch + 1;
  if (t.state === "running") {
    await endLinkedSessionOf(db, t.userId, at, t);
    await closeRun(db, refOf(t), at);
  }
  // Ended earlier than now (a switch from an earlier moment): its holes past that end go.
  const cuts = parseCuts(t.cuts);
  const past = cuts.some((c) => c.to > at.getTime());
  await db
    .update(timers)
    .set({
      state: "paused",
      accumulatedSeconds: rawSeconds(t, at),
      pausedAt: at,
      updatedAt: now,
      epoch,
      ...(past ? { cuts: storedCuts(recutTo(cuts, await ranOf(db, refOf(t), at))) } : {}),
      ...released,
    })
    .where(eq(timers.id, t.id));
  return epoch;
}

/**
 * Timer ops are answered again on a retry for a day, then forgotten (not the epoch floor); runs and shares a month after
 * their log; agent tracking rows once no timer backs them.
 */
export async function purgeTimerOps(now = Date.now()) {
  await getDb().delete(timerOps).where(and(lt(timerOps.createdAt, new Date(now - 86_400_000)), ne(timerOps.opId, EPOCH_FLOOR)));
  await pruneOldRuns(getDb(), new Date(now));
  await dropStaleTracking(getDb());
}

const issueInput = { issueKey: issueKeyInput, connectionId: connectionInput };

/** One timer of the user, under the lock: its row, or nothing. */
export async function rowOf(tx: Tx, userId: number, connectionId: number, issueKey: string) {
  return (await tx.select().from(timers).where(timerOf(userId, connectionId, issueKey)).limit(1))[0];
}

/**
 * The connection a timer is let go on (paused, discarded, moved away): an
 * archived one of the user's too, or its timers could never be ended.
 */
async function leavingConnection(userId: number, issueKey: string, connectionId?: number) {
  if (connectionId === undefined) return issueConnection(userId, issueKey);
  const [row] = await getDb()
    .select()
    .from(connections)
    .where(and(eq(connections.id, connectionId), eq(connections.userId, userId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.connections.notFound") });
  return row;
}

/** A connection archived: its running timers pause (nothing may run on there), their owners let go. */
export async function pauseTimersOf(userId: number, connectionId: number) {
  const now = new Date();
  await act(userId, undefined, async (tx) => {
    const running = await tx
      .select()
      .from(timers)
      .where(and(eq(timers.userId, userId), eq(timers.connectionId, connectionId), eq(timers.state, "running")));
    for (const t of running) await pauseTimer(tx, t, now);
    return { epoch: await epochOf(tx, userId) };
  });
}

/**
 * An action on one timer: the issue's connection resolved before the lock,
 * then the timer's row (or nothing) read under it. Each action answers its
 * own not-found. `leaving`: an action that only lets the timer go, allowed
 * on an archived connection.
 */
function onTimer<T extends { epoch: number }>(
  ctx: Parameters<typeof whoOf>[0],
  input: { issueKey: string; connectionId?: number; opId?: string },
  fn: (tx: Tx, t: Timer | undefined, c: { now: Date; w: Who; conn: Awaited<ReturnType<typeof issueConnection>>; decided: Decided }) => Promise<T>,
  leaving = false,
): Promise<T> {
  const now = new Date();
  const w = whoOf(ctx);
  return (leaving ? leavingConnection : issueConnection)(ctx.user.id, input.issueKey, input.connectionId).then((conn) =>
    act(ctx.user.id, input.opId, async (tx, decided) => fn(tx, await rowOf(tx, ctx.user.id, conn.id, input.issueKey), { now, w, conn, decided }), w.client),
  );
}

/**
 * Starts (or resumes) an issue's timer inside the user's lock: the body of
 * `start`, shared with a TODO's start (which opens its stretch in the same
 * transaction). See `start` for what it does to the others.
 */
/**
 * How a timer starts while others run: `switch` pauses them (their time asked
 * to be logged), `alongside` leaves them running (timers side by side, their
 * time together shared out at their logs).
 */
export type StartMode = "switch" | "alongside";

/** A timer a start paused: its time is asked to be logged. */
export type SwitchedFrom = { issueKey: string; connectionId: number; seconds: number; note: string; stoppedAt: Date };

/** What a timer being paused by a switch leaves behind for the client: its time on whole minutes (minuteSpan), maybe none. */
const switchedOf = (o: Timer, at: Date): SwitchedFrom => {
  const span = minuteSpan(at, elapsedSeconds(o, at));
  return { issueKey: o.issueKey, connectionId: o.connectionId, seconds: span.seconds, note: o.note, stoppedAt: span.end };
};

/**
 * A running timer switched away from (a start, a TODO's): paused, its time
 * asked to be logged on every page. With nothing on whole minutes (a passing
 * click, its moments rounded to the same minute), it goes as a discard does.
 * `gone`: the epoch the removed row reached, for the next one to start above.
 * `at`: where its time ends (what was measured on it after that goes too).
 */
async function switchAway(tx: Tx, o: Timer, now: Date, w: Who, decided: Decided, at: Date): Promise<{ switched: SwitchedFrom | null; gone: number }> {
  const switched = switchedOf(o, at);
  if (switched.seconds === 0) {
    await endLinkedSessionOf(tx, o.userId, at, o);
    await tx.delete(timers).where(eq(timers.id, o.id));
    await keepEpochFloor(tx, o.userId, o.epoch + 1);
    await forgetTracking(tx, refOf(o));
    await discardRuns(tx, refOf(o));
    await pruneRuns(tx, o.userId, now);
    return { switched: null, gone: o.epoch + 1 };
  }
  const cut = at.getTime() < now.getTime();
  const ranBefore = cut ? await runsBefore(tx, refOf(o), now) : [];
  await pauseTimer(tx, o, now, at);
  if (cut) await trimActivity(tx, refOf(o), ranBefore, now);
  const [paused] = await tx.select().from(timers).where(eq(timers.id, o.id));
  decided(await openTimerLogIn(tx, paused, { end: switched.stoppedAt, seconds: switched.seconds }, { client: w.client, label: w.label }));
  return { switched, gone: 0 };
}

/**
 * Every timer of `running` switched away from, in turn: what each leaves to log, whether one was another
 * device's, and the epoch the gone ones reached. `at`: where their time ends, now unless said (`now`: the
 * moment it is done, for the leases, `updatedAt` and what is cleaned up).
 */
export async function switchAll(tx: Tx, running: Timer[], now: Date, w: Who, decided: Decided, at: Date = now) {
  const switchedFromAll: SwitchedFrom[] = [];
  let gone = 0;
  for (const o of running) {
    const away = await switchAway(tx, o, now, w, decided, at);
    if (away.switched) switchedFromAll.push(away.switched);
    gone = Math.max(gone, away.gone);
  }
  return { switchedFromAll, switchedFrom: switchedFromAll.at(-1) ?? null, tookOver: running.some((o) => heldElsewhere(o, w, now)), gone };
}

/** A hole shorter than this before a Play is never asked about (openGap): no hole, the time joins on. */
const JOIN_MS = 60_000;

/**
 * Where a Play with nothing running begins: right where the time before it
 * ended (a stop, or the worklog it was logged as) when that was under a
 * minute ago, so stop then Play leaves no gap nor slides a resumed block;
 * otherwise now. The hole is measured from where the page draws it (a stop's
 * minute when rounded up), the start is the moment itself.
 */
async function joinedStart(tx: Tx, userId: number, now: Date): Promise<Date> {
  const day = startOfDay(now);
  const paused = await tx
    .select({ pausedAt: timers.pausedAt, updatedAt: timers.updatedAt })
    .from(timers)
    .where(and(eq(timers.userId, userId), eq(timers.state, "paused")));
  const logs = await tx
    .select({ started: worklogs.started, seconds: worklogs.timeSpentSeconds })
    .from(worklogs)
    .where(and(eq(worklogs.userId, userId), gte(worklogs.started, day), lt(worklogs.started, now)));
  const stops = paused.map((p) => (p.pausedAt ?? p.updatedAt).getTime()).filter((ms) => ms >= day.getTime());
  const ends = [...stops, ...logs.map((w) => w.started.getTime() + w.seconds * 1000)];
  if (ends.length === 0) return now;
  const end = Math.max(...ends);
  const hole = Math.max(end, ...stops.map(onMinute));
  return end < now.getTime() && now.getTime() - hole < JOIN_MS ? new Date(end) : now;
}

/**
 * A Switch from an earlier moment, checked on the timers it ends there (read under the lock): all of them
 * running since before it (that time would count twice), and each left with something to log.
 */
function assertSwitchFrom(others: Timer[], from: Date, now: Date) {
  const since = switchEarliest(others.map((o) => ({ runningSince: o.startedAt })));
  if (from.getTime() < since) throw new TRPCError({ code: "CONFLICT", message: tr("server.timers.switchBefore", { time: hhmm(new Date(since)) }) });
  const emptied = others.find((o) => leftWithNothing(elapsedSeconds(o, now), from, elapsedSeconds(o, from)));
  if (emptied) throw new TRPCError({ code: "CONFLICT", message: tr("server.timers.switchEmpties", { key: emptied.issueKey }) });
}

export async function startTimerIn(
  tx: Tx,
  w: Who,
  userId: number,
  connectionId: number,
  issueKey: string,
  /**
   * keepTodo: a coding agent's start leaves the TODO the user works on alone (the user's focus is theirs).
   * endOthersAtFrom: a switch with `from` ends the other running timers there, not now (the agent's card
   * only: without it a `from` is refused while anything runs).
   */
  opts: { force?: boolean; from: Date | null; mode?: StartMode; parallelOff?: boolean; keepTodo?: boolean; endOthersAtFrom?: boolean },
  now: Date,
  decided: Decided = () => undefined,
) {
  const from = opts.from;
  const mode = opts.mode ?? "switch";
  const running = await tx
    .select()
    .from(timers)
    .where(and(eq(timers.userId, userId), eq(timers.state, "running")));
  const isTarget = (o: Timer) => o.issueKey === issueKey && o.connectionId === connectionId;
  // Overlapping time refused: nothing starts beside another running timer (a take-over of a lone one still does).
  if (mode === "alongside" && opts.parallelOff && running.some((o) => !isTarget(o))) {
    throw new TRPCError({ code: "CONFLICT", message: tr("server.timers.parallelBlocked") });
  }
  // Alongside, the others are left alone: only the one started is checked.
  for (const r of running) if ((mode === "switch" || isTarget(r)) && heldElsewhere(r, w, now) && !opts.force) refuse("held", r);
  if (from) {
    // Another timer's time covers it: one running (it would be paused now, its time
    // counted twice, unless the switch ends it there), or one paused after it.
    const handsOver = opts.endOthersAtFrom && mode === "switch" && running.length > 0 && !running.some(isTarget);
    if (handsOver) assertSwitchFrom(running, from, now);
    else if (running.length > 0) throw new TRPCError({ code: "CONFLICT", message: tr("server.timers.fromWhileRunning") });
    const paused = await tx
      .select({ pausedAt: timers.pausedAt })
      .from(timers)
      .where(and(eq(timers.userId, userId), eq(timers.state, "paused")));
    if (paused.some((p) => p.pausedAt && p.pausedAt.getTime() > from.getTime())) {
      throw new TRPCError({ code: "CONFLICT", message: tr("server.timers.fromBeforePause") });
    }
  }
  const startedAt = from ?? (running.length === 0 ? await joinedStart(tx, userId, now) : now);
  // An issue timer takes the focus: a TODO worked on without one stops where this starts
  // (not when a coding agent starts one: the user's own focus is not the agent's to end).
  // Asymmetric on purpose: the user's start of a TODO without an issue (todos.startWork) or a
  // switch does pause the agent's timer, as any other (one focus, the user's).
  if (!opts.keepTodo) await endSession(tx, userId, startedAt, false);
  // A switch pauses every other running timer; alongside they run on.
  const others = mode === "switch" ? running.filter((o) => !isTarget(o)) : [];
  // `gone`: the epoch a timer gone in the switch reached; what comes next starts above it.
  const { switchedFromAll, switchedFrom, gone, ...switched } = await switchAll(tx, others, now, w, decided, from ?? now);
  let tookOver = switched.tookOver;
  const existing = await rowOf(tx, userId, connectionId, issueKey);
  if (existing?.state === "running" && heldByAgent(existing, now) && !isAgentDevice(w.device)) {
    // A coding agent runs it: the user's Play leaves it the agent's (the time is the same, once).
    const epoch = gone > existing.epoch ? Math.max(existing.epoch + 1, gone) : existing.epoch;
    if (epoch !== existing.epoch) await tx.update(timers).set({ epoch, updatedAt: now }).where(eq(timers.id, existing.id));
    return { ok: true, switchedFrom, switchedFromAll, tookOver: false, epoch: Math.max(epoch, await epochOf(tx, userId)) };
  }
  if (existing?.state === "running") {
    // Already running: this device takes control (or renews it); the time is untouched.
    tookOver ||= heldElsewhere(existing, w, now);
    const moves = existing.ownerDevice !== (w.device ?? null);
    const epoch = moves || gone > existing.epoch ? Math.max(existing.epoch + 1, gone) : existing.epoch;
    await tx.update(timers).set({ ...ownedBy(w, now), epoch, updatedAt: now }).where(eq(timers.id, existing.id));
    return { ok: true, switchedFrom, switchedFromAll, tookOver, epoch: Math.max(epoch, await epochOf(tx, userId)) };
  }
  await openRun(tx, { userId, connectionId, issueKey }, startedAt);
  // Resumed: the question to log its time no longer stands.
  if (existing) decided(await endTimerLogIn(tx, userId, connectionId, issueKey, "resumed", { client: w.client, label: w.label }));
  if (existing) {
    await tx
      .update(timers)
      .set({ state: "running", startedAt, pausedAt: null, updatedAt: now, epoch: Math.max(existing.epoch, gone) + 1, ...ownedBy(w, now) })
      .where(eq(timers.id, existing.id));
  } else {
    await tx.insert(timers).values({
      userId,
      connectionId,
      issueKey,
      state: "running",
      startedAt,
      accumulatedSeconds: 0,
      epoch: await nextEpoch(tx, userId),
      ...ownedBy(w, now),
    });
  }
  return { ok: true, switchedFrom, switchedFromAll, tookOver, epoch: Math.max(await epochOf(tx, userId), gone) };
}

/**
 * Stops a timer inside the user's lock (its checks done by the caller): paused,
 * and every page of the user asked to log it until one does. A running timer
 * ends now with all its time, whoever stops it (a coding agent's orphaned one
 * too: the user sets another end at Log time when it ran on unattended).
 */
export async function stopIn(tx: Tx, t: Timer, now: Date, w: Who, decided: Decided) {
  // Already paused: its time ended at the pause, not now.
  const { end: stoppedAt, seconds } = stopSpan(t.state === "running" ? now : (t.pausedAt ?? t.updatedAt), elapsedSeconds(t, now));
  const epoch = t.state === "running" ? await pauseTimer(tx, t, now) : t.epoch;
  const paused = await rowOf(tx, t.userId, t.connectionId, t.issueKey);
  const d = paused ? await openTimerLogIn(tx, paused, { end: stoppedAt, seconds }, { client: w.client, label: w.label }) : null;
  decided(d);
  return { seconds, note: t.note, stoppedAt, epoch, decision: d ? { id: d.id, revision: d.revision } : null };
}

/**
 * A start counted from an earlier moment of today (a gap's start, or when an agent's work began): never
 * in the future nor on another day, and over free time only, whatever the overlap policy (it would
 * count twice), checked and started under the write lease, so no worklog lands in it meanwhile.
 * Without a moment it just starts.
 */
export async function startChecked<T>(userId: number, from: Date | null, now: Date, start: () => Promise<T>): Promise<T> {
  if (!from) return start();
  if (from.getTime() > now.getTime()) throw new TRPCError({ code: "BAD_REQUEST", message: tr("server.timers.fromFuture") });
  if (dayKey(from) !== dayKey(now)) throw new TRPCError({ code: "BAD_REQUEST", message: tr("server.timers.fromToday") });
  return withWriteLease(userId, async () => {
    await assertNoOverlap(userId, { start: from, seconds: Math.max(1, Math.floor((now.getTime() - from.getTime()) / 1000)) }, undefined, true);
    return start();
  });
}

/** A coding agent's heartbeat: renews the lease of every timer its session (`device`) runs. */
export async function renewLease(userId: number, device: string, now = new Date()): Promise<number> {
  return withTimerLock(userId, async (tx) => {
    const mine = await tx
      .update(timers)
      .set({ leaseUntil: new Date(now.getTime() + TIMER_LEASE_MS) })
      .where(and(eq(timers.userId, userId), eq(timers.state, "running"), eq(timers.ownerDevice, device)))
      .returning({ id: timers.id });
    return mine.length;
  });
}

export const timersRouter = createRouter({
  /**
   * All timers of the user, with elapsed computed at request time and who
   * controls each: this device, another one (with its lease live), or nobody
   * any more (orphaned: free to take).
   */
  list: protectedProcedure.query(async ({ ctx }) => {
    const rows = await getDb().select().from(timers).where(eq(timers.userId, ctx.user.id));
    const now = new Date();
    const split = new Map<number, { overlap: number; byDefault: number }>();
    // Where a timer with holes is on the day (its runs without them), and when it first ran.
    const cut = new Map<number, { pieces: { start: Date; seconds: number }[] }>();
    const reads = await splitInputsOf(getDb(), ctx.user.id, rows, now);
    for (const t of rows) {
      const id = timerId(t.connectionId, t.issueKey);
      const read = reads.get(id);
      if (t.cuts !== "[]") cut.set(t.id, { pieces: piecesOf((read?.runs ?? []).filter((r) => r.timer === id && !r.logged), []).map((p) => ({ start: new Date(p.start), seconds: p.seconds })) });
      if (!read || read.runs.length === 0) continue;
      const s = splitOf(id, stretchesOf(id, read.runs, read.shares), {}, elapsedSeconds(t, now));
      if (s.groups.length === 0) continue;
      split.set(t.id, {
        overlap: Math.round(s.groups.reduce((a, g) => a + g.seconds, 0)),
        byDefault: Math.round(s.aloneSeconds + s.groups.reduce((a, g) => a + g.shareSeconds, 0)),
      });
    }
    // How its time split between the user and Claude Code, when a session measured it.
    const measured = await liveSplits(ctx.user.id, rows, now).catch(() => new Map<string, never>());
    return rows.map((t) => {
      const ownedHere = !!t.ownerDevice && t.ownerDevice === ctx.deviceId;
      const live = leaseLive(t, now);
      const cuts = parseCuts(t.cuts);
      const trackedFrom = new Date((t.state === "running" ? t.startedAt : (t.pausedAt ?? t.updatedAt)).getTime() - t.accumulatedSeconds * 1000);
      const firstRan = (reads.get(timerId(t.connectionId, t.issueKey))?.runs ?? []).filter((r) => r.timer === timerId(t.connectionId, t.issueKey) && !r.logged).map((r) => r.start);
      return {
        issueKey: t.issueKey,
        connectionId: t.connectionId,
        state: t.state,
        note: t.note,
        elapsedSeconds: elapsedSeconds(t, now),
        /** Paused/stopped: when (its worklog ends there); null while running */
        pausedAt: t.state === "running" ? null : (t.pausedAt ?? t.updatedAt),
        serverNow: now,
        epoch: t.epoch,
        /** Running: when this run began (server clock) */
        runningSince: t.state === "running" ? t.startedAt : null,
        /** Where its time is taken to begin (server clock): right before this run, or before the pause, with what it counted earlier */
        trackedFrom,
        /** Holes cut in it before its log (timers.setCuts), in order: out of its elapsedSeconds, given back when removed */
        cuts: cuts.map((c) => ({ from: new Date(c.from), to: new Date(c.to) })),
        /** With holes: where its time is on the day, one worklog each at the log, on whole minutes; null without */
        pieces: cut.get(t.id)?.pieces ?? null,
        /** The earliest moment a hole may be cut at: when it first ran */
        ranFrom: new Date(Math.min(trackedFrom.getTime(), ...firstRan, ...cuts.map((c) => c.from))),
        /**
         * Paused/stopped after a single run (never paused before): its time ran
         * without a break, so it is placed in one piece, over a lunch break too.
         */
        unbroken:
          t.state !== "running" &&
          cuts.length === 0 &&
          Math.abs(((t.pausedAt ?? t.updatedAt).getTime() - t.startedAt.getTime()) / 1000 - t.accumulatedSeconds) < 60,
        ownerLabel: t.ownerLabel,
        /** This device controls it */
        ownedHere,
        /** Another device controls it now: act only by taking over (never a coding agent's: the user acts on it as their own) */
        heldElsewhere: live && !ownedHere && !isAgentDevice(t.ownerDevice),
        /** A coding agent's timer (a Claude Code session): its label, and whether the session is active (else orphaned) */
        byAgent: isAgentDevice(t.ownerDevice) ? { label: t.ownerLabel, live } : null,
        /** Its owner went silent (slept, closed, offline): running, and free to take */
        orphaned: t.state === "running" && !!t.ownerDevice && !live && !ownedHere,
        /** Last heartbeat's lease end (the owner was last heard a lease before) */
        leaseUntil: t.leaseUntil,
        /** Of its time, how much ran together with other timers (shared out at the log) */
        overlapSeconds: split.get(t.id)?.overlap ?? 0,
        /** What its log takes with the default shares (its whole time when it ran alone) */
        defaultSeconds: split.get(t.id)?.byDefault ?? elapsedSeconds(t, now),
        /** Its time as Claude Code measured it (docs/work/agent-activity.md): seconds per bucket, and what no session measured; null when none did */
        agentSplit: measured.get(`${t.connectionId}|${t.issueKey}`) ?? null,
      };
    });
  }),

  /**
   * Start (or resume) the timer on an issue. With `mode: "switch"` (the
   * default) the timers running on other issues are stopped (paused) and
   * returned as `switchedFromAll` (`switchedFrom`: the last of them) so the
   * client asks to log their time; they stay paused until logged or
   * discarded. With `alongside` they run on, side by side with it: refused
   * while overlapping time is refused (overlap policy "block"). While another
   * device holds a timer this would pause, only `force` (a take-over) acts;
   * taking over the same issue moves control only: the time runs on, once.
   */
  start: protectedProcedure
    .input(
      z.object({
        ...issueInput,
        ...control,
        device: z.string().max(60).optional(),
        /** Counted from this moment of today (the start of the gap it fills), not from now. */
        from: z.iso.datetime({ offset: true }).optional(),
        /** What happens to the timers already running: paused (switch) or left running beside it */
        mode: z.enum(["switch", "alongside"]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const w = whoOf(ctx, input.device);
      const conn = await issueConnection(ctx.user.id, input.issueKey, input.connectionId);
      const from = input.from === undefined ? null : new Date(input.from);
      const mode = input.mode ?? "switch";
      if (mode === "alongside" && from) throw new TRPCError({ code: "BAD_REQUEST", message: tr("server.timers.alongsideFrom") });
      const parallelOff = mode === "alongside" && (await getSettings(ctx.user.id)).overlapPolicy === "block";
      // One transaction under the user's lock: two concurrent starts (two tabs,
      // two devices) can't both see "nothing running" and leave two timers going.
      const start = () => act(ctx.user.id, input.opId, (tx, decided) => startTimerIn(tx, w, ctx.user.id, conn.id, input.issueKey, { force: input.force, from, mode, parallelOff }, now, decided), w.client);
      return startChecked(ctx.user.id, from, now, start);
    }),

  /**
   * The owner's heartbeat: renews its lease on every timer it runs. A device
   * that lost control (taken over, paused elsewhere) learns it here: `owned`
   * false. One back from sleep or offline whose timers nobody took gets its
   * lease again.
   */
  heartbeat: protectedProcedure.mutation(async ({ ctx }) => {
    const now = new Date();
    if (!ctx.deviceId) return { owned: false, epoch: 0 };
    return withTimerLock(ctx.user.id, async (tx) => {
      const mine = await tx
        .update(timers)
        .set({ leaseUntil: new Date(now.getTime() + TIMER_LEASE_MS) })
        .where(and(eq(timers.userId, ctx.user.id), eq(timers.state, "running"), eq(timers.ownerDevice, ctx.deviceId ?? "")))
        .returning({ epoch: timers.epoch });
      if (mine.length === 0) return { owned: false, epoch: await epochOf(tx, ctx.user.id) };
      return { owned: true, epoch: Math.max(...mine.map((m) => m.epoch)) };
    });
  }),

  pause: protectedProcedure.input(z.object({ ...issueInput, ...control })).mutation(async ({ ctx, input }) => {
    return onTimer(ctx, input, async (tx, t, { now, w }) => {
      if (!t || t.state !== "running") return { ok: true, epoch: await epochOf(tx, ctx.user.id) };
      mayAct(t, w, now, input);
      return { ok: true, epoch: await pauseTimer(tx, t, now) };
    }, true);
  }),

  /**
   * Stop the timer: it is paused and the tracked time returned (rounded to
   * minutes). The timer is cleared only when the time is actually logged
   * (worklogs.create with fromTimer), so cancelling the log loses nothing.
   */
  stop: protectedProcedure.input(z.object({ ...issueInput, ...control })).mutation(async ({ ctx, input }) => {
    return onTimer(ctx, input, async (tx, t, { now, w, decided }) => {
      if (!t) return { found: false as const, seconds: 0, note: "", stoppedAt: null, epoch: await epochOf(tx, ctx.user.id) };
      if (t.state === "running") mayAct(t, w, now, input);
      const r = await stopIn(tx, t, now, w, decided);
      return { found: true as const, seconds: r.seconds, note: r.note, stoppedAt: r.stoppedAt, epoch: r.epoch, decision: r.decision };
    });
  }),

  /** What the user is doing on this timer (becomes the worklog comment): any device may write it. */
  setNote: protectedProcedure
    .input(z.object({ ...issueInput, note: z.string().max(500) }))
    .mutation(async ({ ctx, input }) => {
      const conn = await issueConnection(ctx.user.id, input.issueKey, input.connectionId);
      return act(ctx.user.id, undefined, async (tx) => {
        await tx.update(timers).set({ note: input.note, updatedAt: new Date() }).where(timerOf(ctx.user.id, conn.id, input.issueKey));
        return { ok: true, epoch: await epochOf(tx, ctx.user.id) };
      });
    }),

  /**
   * Remove away time (idle detection). Never goes below zero; a running
   * timer keeps running from now with the reduced total.
   */
  trim: protectedProcedure
    .input(z.object({ ...issueInput, ...control, seconds: z.number().int().min(1).max(7 * 24 * 3600) }))
    .mutation(async ({ ctx, input }) => {
      return onTimer(ctx, input, async (tx, t, { now, w }) => {
        if (!t) return { found: false as const, elapsedSeconds: 0, epoch: await epochOf(tx, ctx.user.id) };
        mayAct(t, w, now, input);
        const remaining = Math.max(0, rawSeconds(t, now) - input.seconds);
        const ranBefore = await runsBefore(tx, refOf(t), now);
        if (t.state === "running") await trimSession(tx, ctx.user.id, input.seconds, now, t);
        // The away time leaves its runs too: the last of them, up to now (or its pause).
        await trimRuns(tx, refOf(t), input.seconds, t.state === "running" ? now : (t.pausedAt ?? now));
        // What Claude Code measured in the away time goes with it (docs/work/agent-activity.md).
        await trimActivity(tx, refOf(t), ranBefore, now);
        if (t.state === "running") await openRun(tx, refOf(t), now);
        const [row] = await tx
          .update(timers)
          .set({ accumulatedSeconds: remaining, startedAt: now, updatedAt: now, epoch: t.epoch + 1 })
          .where(eq(timers.id, t.id))
          .returning();
        // A hole past the new end goes with that time, one across it ends there.
        const cuts = await recut(tx, row, parseCuts(t.cuts), now);
        if (t.cuts !== "[]") await tx.update(timers).set({ cuts: storedCuts(cuts) }).where(eq(timers.id, t.id));
        return { found: true as const, elapsedSeconds: Math.max(0, remaining - cutSeconds(cuts)), epoch: t.epoch + 1 };
      });
    }),

  /**
   * The timer moved to another issue with its count (started on the wrong
   * one): running it runs on there, paused it waits there. When that issue
   * has a timer already, its time and this one's add up (notes joined). The
   * TODO worked on with it follows to the new issue, its time running on.
   */
  move: protectedProcedure
    .input(z.object({ ...issueInput, ...control, toIssueKey: issueKeyInput, toConnectionId: connectionInput }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const w = whoOf(ctx);
      const from = await leavingConnection(ctx.user.id, input.issueKey, input.connectionId);
      const to = await issueConnection(ctx.user.id, input.toIssueKey, input.toConnectionId);
      if (from.id === to.id && input.issueKey === input.toIssueKey) {
        throw new TRPCError({ code: "BAD_REQUEST", message: tr("server.timers.moveSame") });
      }
      return act(ctx.user.id, input.opId, async (tx, decided) => {
        const a = await rowOf(tx, ctx.user.id, from.id, input.issueKey);
        if (!a) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.timers.moveNone", { key: input.issueKey }) });
        mayAct(a, w, now, input);
        const b = await rowOf(tx, ctx.user.id, to.id, input.toIssueKey);
        // Merging into a timer another device runs takes it over: only on purpose, as for its own actions.
        if (b) mayAct(b, w, now, { force: input.force });
        const seconds = elapsedSeconds(a, now);
        let mergedSeconds = 0;
        const running = a.state === "running" || b?.state === "running";
        const epoch = await nextEpoch(tx, ctx.user.id);
        // The new issue's row (set here: a key unchanged on another tracker fires no link trigger).
        const [item] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(issueAt(ctx.user.id, to.id, input.toIssueKey))
          .limit(1);
        const itemId = item?.id ?? null;
        const note = [b?.note, a.note].filter((n): n is string => !!n && n.trim() !== "").join(" · ").slice(0, 500);
        // Its runs go along: closed here, one run from now if it runs on.
        const target = { userId: ctx.user.id, connectionId: to.id, issueKey: input.toIssueKey };
        await closeRun(tx, refOf(a), now);
        if (b) await closeRun(tx, refOf(b), now);
        await renameRuns(tx, ctx.user.id, { connectionId: from.id, issueKey: input.issueKey }, { connectionId: to.id, issueKey: input.toIssueKey });
        await renameTracking(tx, ctx.user.id, { connectionId: from.id, issueKey: input.issueKey }, { connectionId: to.id, issueKey: input.toIssueKey });
        await renameActivity(tx, ctx.user.id, { connectionId: from.id, issueKey: input.issueKey }, { connectionId: to.id, issueKey: input.toIssueKey });
        if (running) await openRun(tx, target, now);
        if (!b) {
          await tx
            .update(timers)
            .set({
              connectionId: to.id,
              issueKey: input.toIssueKey,
              itemId,
              epoch,
              updatedAt: now,
              ...(a.state === "running" ? ownedBy(w, now) : {}),
            })
            .where(eq(timers.id, a.id));
        } else {
          // Two counts on one issue: added up, running if either ran.
          const base = rawSeconds(b, now) + rawSeconds(a, now);
          const pausedAt = [a.pausedAt, b.pausedAt].filter((d): d is Date => d !== null).sort((x, y) => y.getTime() - x.getTime())[0] ?? now;
          await tx.delete(timers).where(eq(timers.id, a.id));
          const [row] = await tx
            .update(timers)
            .set({
              accumulatedSeconds: base,
              startedAt: now,
              state: running ? "running" : "paused",
              pausedAt: running ? null : pausedAt,
              note,
              epoch,
              updatedAt: now,
              ...(running ? ownedBy(w, now) : released),
            })
            .where(eq(timers.id, b.id))
            .returning();
          // The holes of both, where the two together still ran.
          const cuts = await recut(tx, row, [...parseCuts(a.cuts), ...parseCuts(b.cuts)], now);
          await tx.update(timers).set({ cuts: storedCuts(cuts) }).where(eq(timers.id, b.id));
          mergedSeconds = Math.max(0, base - cutSeconds(cuts));
        }
        // Its log question (and the target's) asked again of the timer as it is now: none left on the old issue.
        const by = { client: w.client, label: w.label };
        const asked = [await endTimerLogIn(tx, ctx.user.id, from.id, input.issueKey, "moved", by), b ? await endTimerLogIn(tx, ctx.user.id, to.id, input.toIssueKey, "moved", by) : null];
        asked.forEach(decided);
        const moved = asked.some(Boolean) && !running ? await rowOf(tx, ctx.user.id, to.id, input.toIssueKey) : undefined;
        if (moved) decided(await askTimerLogIn(tx, moved, by));
        // The TODO worked on with it (not another timer's): tied to the new issue now (its comment or note stays on the old one).
        const working = await linkedTo(tx, ctx.user.id, { connectionId: from.id, issueKey: input.issueKey });
        if (working?.linked === 1 && working.todoId !== null) {
          await tx
            .update(todos)
            .set({ connectionId: to.id, issueKey: input.toIssueKey, itemId, commentId: null, commentExcerpt: null, issueNoteId: null, updatedAt: now })
            .where(and(eq(todos.id, working.todoId), eq(todos.userId, ctx.user.id)));
        }
        const total = b ? mergedSeconds : seconds;
        // Stopped (paused) there: what its log asks for, rounded as a stop's.
        return { ok: true, seconds, total, toLog: roundToMinute(total), running, note, merged: !!b, epoch };
      });
    }),

  /**
   * What a log of the timer splits: its time (`trackedSeconds`, up to `until`)
   * and every run and share it ran beside, for contracts/timerSplit.ts to share
   * out as the Log time dialog's percentages are edited. No other run beside
   * it: nothing to split.
   */
  split: protectedProcedure
    .input(z.object({ ...issueInput, until: z.iso.datetime({ offset: true }).optional() }))
    .query(async ({ ctx, input }) => {
      const now = new Date();
      const until = input.until && new Date(input.until).getTime() < now.getTime() ? new Date(input.until) : now;
      const conn = await issueConnection(ctx.user.id, input.issueKey, input.connectionId);
      const [t] = await getDb().select().from(timers).where(timerOf(ctx.user.id, conn.id, input.issueKey)).limit(1);
      const target = timerId(conn.id, input.issueKey);
      if (!t) return { target, until, epoch: null, cuts: [] as { from: Date; to: Date }[], trackedSeconds: 0, runs: [] as SplitRun[], shares: [] as { timer: string; start: number; end: number; bp: number }[] };
      const read = await splitInputs(getDb(), refOf(t), until);
      return {
        target,
        until,
        /** The timer as this answer read it: a log of these pieces sends it (timerEpoch), refused once the timer changed */
        epoch: t.epoch,
        /** Its holes: already out of its runs and of trackedSeconds */
        cuts: parseCuts(t.cuts).map((c) => ({ from: new Date(c.from), to: new Date(c.to) })),
        trackedSeconds: elapsedSeconds(t, until),
        runs: read.runs.filter((r) => r.start < until.getTime()).map((r) => ({ ...r, end: Math.min(r.end, until.getTime()) })),
        shares: read.shares,
      };
    }),

  /**
   * The holes cut in a timer not logged yet, running or stopped: all of them
   * as the page has them, replacing the ones before (one added, moved or
   * removed is one call, so an edit never passes through a state without the
   * hole). Nothing else of the timer changes: a hole removed gives its time
   * back, and only the log settles them (one worklog per piece). From any of
   * the user's devices, whoever runs it, as its note; the epoch the page saw
   * is asked for, stopped or not: a page behind never drops a hole made on
   * another one.
   */
  setCuts: protectedProcedure
    .input(
      z.object({
        ...issueInput,
        epoch: z.number().int().nonnegative(),
        opId: control.opId,
        cuts: z.array(z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })).max(MAX_CUTS * 2),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return onTimer(ctx, input, async (tx, t, { now, decided }) => {
        if (!t) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.timers.moveNone", { key: input.issueKey }) });
        if (t.epoch !== input.epoch) refuse("moved", t);
        const cuts = await cutTimer(tx, t, input.cuts.map((c) => ({ from: Date.parse(c.from), to: Date.parse(c.to) })), now);
        const row = await saveCuts(tx, t, cuts, now);
        // Asked to be logged: the question is of the timer as it is now.
        if (row.state !== "running") decided(await refreshTimerLogIn(tx, row));
        return { ok: true, epoch: row.epoch, elapsedSeconds: elapsedSeconds(row, now), cuts: cuts.map((c) => ({ from: new Date(c.from), to: new Date(c.to) })) };
      });
    }),

  /** Discard the timer without logging time. */
  discard: protectedProcedure.input(z.object({ ...issueInput, ...control })).mutation(async ({ ctx, input }) => {
    return onTimer(ctx, input, async (tx, t, { now, w, decided }) => {
      if (!t) return { ok: true, epoch: await epochOf(tx, ctx.user.id) };
      mayAct(t, w, now, input);
      if (t.state === "running") await endLinkedSessionOf(tx, ctx.user.id, now, t);
      await tx.delete(timers).where(eq(timers.id, t.id));
      await keepEpochFloor(tx, ctx.user.id, t.epoch + 1);
      await forgetTracking(tx, refOf(t));
      // Nothing left to log: its question ends everywhere.
      decided(await endTimerLogIn(tx, ctx.user.id, t.connectionId, t.issueKey, "discarded", { client: w.client, label: w.label }));
      // Its time never happened: the time it ran with others is theirs alone.
      await discardRuns(tx, refOf(t));
      await pruneRuns(tx, ctx.user.id, now);
      // Gone rows can't carry an epoch: the next one starts above it.
      return { ok: true, epoch: t.epoch + 1 };
    }, true);
  }),
});
