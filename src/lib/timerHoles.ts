import { addDays, startOfDay } from "@contracts/time";
import type { CutInput } from "@contracts/timerCuts";

/** A timer as its holes are cut: when it first ran, and its end (its stop, else now). */
export type HoleRange = { from: number; to: number };

const MINUTE = 60_000;
/** The hole offered first: the last quarter of an hour. */
const DEFAULT_MS = 15 * MINUTE;
const floorMinute = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;
const ceilMinute = (ms: number) => Math.ceil(ms / MINUTE) * MINUTE;

/** Where a timer's holes may go. */
export function holeRange(t: { ranFrom: Date | string; pausedAt: Date | string | null }, now = Date.now()): HoleRange {
  const stop = t.pausedAt ? ceilMinute(new Date(t.pausedAt).getTime()) : Infinity;
  return { from: new Date(t.ranFrom).getTime(), to: Math.min(stop, floorMinute(now)) };
}

/** The last quarter of an hour of the timer, a minute left at its start at least; null when it is too short to cut. */
export function defaultHole(r: HoleRange): CutInput | null {
  const from = Math.max(ceilMinute(r.from) + MINUTE, r.to - DEFAULT_MS);
  return from < r.to ? { from, to: r.to } : null;
}

/**
 * The moment a clock time ("10:30") names on a timer that may run past
 * midnight: the first one inside it (after `after`, for a hole's end). None
 * inside: that time on the day the hole starts, else on the timer's last day,
 * for the server to say why not.
 */
export function momentIn(clock: string, r: HoleRange, after?: number): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(clock);
  if (!m) return null;
  const on = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(m[1]), Number(m[2])).getTime();
  for (let day = startOfDay(new Date(r.from)); day.getTime() <= r.to; day = addDays(day, 1)) {
    const at = on(day);
    if (at >= floorMinute(r.from) && at <= r.to && (after === undefined || at > after)) return at;
  }
  return on(startOfDay(new Date(after ?? r.to)));
}

/** The holes with one added, or changed in place of the one at `index`; without it when `next` is null. */
export function withHole(holes: readonly CutInput[], index: number | null, next: CutInput | null): CutInput[] {
  const kept = holes.filter((_, i) => i !== index);
  return next ? [...kept, next].sort((a, b) => a.from - b.from) : kept;
}
