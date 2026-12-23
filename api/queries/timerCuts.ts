// The holes cut in a timer before its log (contracts/timerCuts.ts), kept on its row: applied when its
// time is read, settled only by its log. Everything here runs inside the timer lock's transaction.
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { timerRuns, timers, type Timer } from "@db/schema";
import { checkCuts, cutsAcross, cutSeconds, parseCuts, recutTo, secondsOf, unionOf, within, type CutInput, type Interval, type TimerCut } from "@contracts/timerCuts";
import { t as tr } from "@contracts/i18n";
import type { Tx } from "./connection";
import { consumeRuns, punchRuns, ranOf, uncedeRuns, type TimerRef } from "./timerRuns";

/** Seconds the timer counted at `now`, its holes included: what is stored and added to. */
export const rawSeconds = (t: Timer, now: Date): number =>
  t.accumulatedSeconds + (t.state === "running" ? Math.max(0, Math.floor((now.getTime() - t.startedAt.getTime()) / 1000)) : 0);

/**
 * Seconds of the timer still to log at `at`: its count without its holes. Read at a moment before now (a switch
 * from then, never before its current stretch), a hole after it takes nothing yet, one across it only up to there.
 */
export const netSeconds = (t: Timer, at: Date): number => {
  const past = (c: TimerCut) => (t.state === "running" ? Math.max(0, c.to - Math.max(c.from, at.getTime())) / 1000 : 0);
  return Math.max(0, rawSeconds(t, at) - parseCuts(t.cuts).reduce((sum, c) => sum + Math.max(0, c.seconds - past(c)), 0));
};

const refOf = (t: Timer): TimerRef => ({ userId: t.userId, connectionId: t.connectionId, issueKey: t.issueKey });
export const storedCuts = (cuts: readonly TimerCut[]): string => JSON.stringify(cuts);

/**
 * Time the timer counted that no run shows (older than the runs, or the rest
 * kept of a shorter log) gets a run where the page draws it, right before the
 * others: a hole then stays on the clock time it was cut at.
 */
async function groundRuns(tx: Tx, t: Timer, now: Date): Promise<Interval[]> {
  const ran = await ranOf(tx, refOf(t), now);
  const missing = rawSeconds(t, now) - secondsOf(unionOf(ran));
  if (missing < 60) return ran;
  const end = ran[0]?.start ?? (t.state === "running" ? t.startedAt : (t.pausedAt ?? t.updatedAt)).getTime();
  const start = end - Math.round(missing) * 1000;
  await tx.insert(timerRuns).values({ ...refOf(t), startedAt: new Date(start), endedAt: new Date(end) });
  return [{ start, end }, ...ran];
}

/** The timer's holes as the page asks them (all of them), checked against when it ran: what its row keeps. */
export async function cutTimer(tx: Tx, t: Timer, asked: readonly CutInput[], now: Date): Promise<TimerCut[]> {
  if (asked.length === 0) return [];
  const checked = checkCuts(asked, await groundRuns(tx, t, now), now.getTime());
  if ("refused" in checked) throw new TRPCError({ code: "BAD_REQUEST", message: tr(`server.timers.cut.${checked.refused}`) });
  return checked.cuts;
}

/** The row's holes once its runs changed (trimmed, moved, stopped earlier): kept where it still ran. */
export async function recut(tx: Tx, t: Timer, cuts: readonly CutInput[], now: Date): Promise<TimerCut[]> {
  return cuts.length === 0 ? [] : recutTo(cuts, await groundRuns(tx, t, now));
}

/** What a log settled of a timer's holes, to put back if it fails. */
export type Settled = { was: TimerCut[]; gone: Interval[]; rest: TimerCut[]; seconds: number };

/** The holes in the time a log takes ([from, to], ms) are settled: out of the runs for good; the others stay on the timer. */
export async function settleCuts(tx: Tx, t: Timer, from: number, to: number, now: Date): Promise<Settled> {
  const was = parseCuts(t.cuts);
  if (was.length === 0) return { was, gone: [], rest: [], seconds: 0 };
  const { inside, outside } = cutsAcross(was, from, to, await ranOf(tx, refOf(t), now));
  const gone = await punchRuns(tx, refOf(t), inside);
  return { was, gone, rest: outside, seconds: cutSeconds(was) - cutSeconds(outside) };
}

/** The settled holes come back whole (nothing was logged), beside any cut since. */
export async function unsettleCuts(tx: Tx, ref: TimerRef, s: Settled) {
  await uncedeRuns(tx, ref, s.gone);
}

/**
 * Part of a cut timer's log was written before a piece failed: with its runs
 * as they were before the log, those up to `at` (the failed piece's start) are
 * logged and the rest, with the holes in it, is still to log. The timer's
 * count and holes from there.
 */
export async function relogUpTo(tx: Tx, t: Timer, was: readonly TimerCut[], at: Date, now: Date): Promise<{ accumulatedSeconds: number; cuts: TimerCut[] }> {
  const ref = refOf(t);
  await punchRuns(tx, ref, within(was.map((c) => ({ start: c.from, end: c.to })), -Infinity, at.getTime()));
  await consumeRuns(tx, ref, at, now);
  const ran = await ranOf(tx, ref, now);
  const since = t.state === "running" ? Math.max(0, now.getTime() - t.startedAt.getTime()) / 1000 : 0;
  const rest = was.flatMap((c) => (c.to > at.getTime() ? [{ from: Math.max(c.from, at.getTime()), to: c.to }] : []));
  return { accumulatedSeconds: Math.max(0, Math.round(secondsOf(ran) - since)), cuts: recutTo(rest, ran) };
}

/** Writes the timer's holes; its epoch moves on, so a page acting on the timer as it was is refused. */
export async function saveCuts(tx: Tx, t: Timer, cuts: readonly TimerCut[], now: Date): Promise<Timer> {
  const [row] = await tx.update(timers).set({ cuts: storedCuts(cuts), updatedAt: now, epoch: t.epoch + 1 }).where(eq(timers.id, t.id)).returning();
  return row;
}
