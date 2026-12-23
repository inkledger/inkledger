import { onMinute } from "./time";

/**
 * Holes cut in a timer not logged yet (a break the user forgot to pause for):
 * time the timer did not run, applied when its time is read. Its runs stay as
 * they are until the log, so removing a hole gives its time back. Shared by
 * the server, the Log time dialog and the timeline. Times in ms.
 */

export type Interval = { start: number; end: number };
/** A hole asked for: from and to, on whole minutes. */
export type CutInput = { from: number; to: number };
/** A hole as the timer keeps it. `seconds`: what the timer ran in it (a hole may reach over a pause). */
export type TimerCut = CutInput & { seconds: number };
/** A stretch the timer's log puts on the day, on whole minutes. */
export type Piece = { start: number; seconds: number };

/** The most worklogs one log makes, and so the most pieces a timer is cut in. */
export const MAX_PIECES = 20;
export const MAX_CUTS = MAX_PIECES - 1;

const MINUTE = 60_000;
const floorMinute = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;
const ceilMinute = (ms: number) => Math.ceil(ms / MINUTE) * MINUTE;

/** The intervals in order, the ones that overlap or touch as one; empty ones go. */
export function unionOf(xs: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const x of [...xs].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push({ start: x.start, end: x.end });
  }
  return out;
}

/** `xs` without what `holes` cover. */
export function without(xs: readonly Interval[], holes: readonly Interval[]): Interval[] {
  const gone = unionOf(holes);
  return xs.flatMap((x) => {
    const out: Interval[] = [];
    let at = x.start;
    for (const h of gone) {
      if (h.end <= at || h.start >= x.end) continue;
      if (h.start > at) out.push({ start: at, end: h.start });
      at = Math.max(at, h.end);
    }
    if (at < x.end) out.push({ start: at, end: x.end });
    return out;
  });
}

/** `xs` inside [from, to]. */
export const within = (xs: readonly Interval[], from: number, to: number): Interval[] =>
  xs.map((x) => ({ start: Math.max(x.start, from), end: Math.min(x.end, to) })).filter((x) => x.end > x.start);

export const secondsOf = (xs: readonly Interval[]): number => xs.reduce((a, x) => a + (x.end - x.start), 0) / 1000;

const intervalOf = (c: CutInput): Interval => ({ start: c.from, end: c.to });
export const intervalsOf = (cuts: readonly CutInput[]): Interval[] => cuts.map(intervalOf);

/** The time the holes take from the timer's count. */
export const cutSeconds = (cuts: readonly TimerCut[]): number => cuts.reduce((a, c) => a + c.seconds, 0);

const isCut = (c: unknown): c is TimerCut =>
  typeof c === "object" && c !== null && ["from", "to", "seconds"].every((k) => typeof (c as Record<string, unknown>)[k] === "number");

/** The holes as the timer's row keeps them (none when it can't be read). */
export function parseCuts(raw: string | null | undefined): TimerCut[] {
  if (!raw || raw === "[]") return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(isCut) : [];
  } catch {
    return [];
  }
}

const measured = (c: Interval, ran: readonly Interval[]): TimerCut => ({ from: c.start, to: c.end, seconds: Math.round(secondsOf(within(ran, c.start, c.end))) });

/**
 * What a timer that ran `ran` logs once cut, one worklog per piece: its
 * moments rounded to the minute (not its lengths, as minuteSpan), a gap under
 * a minute between two runs joined on. A piece that rounds to nothing goes.
 */
export function piecesOf(ran: readonly Interval[], cuts: readonly CutInput[]): Piece[] {
  const out: Interval[] = [];
  for (const x of without(unionOf(ran), intervalsOf(cuts))) {
    const last = out.at(-1);
    // Never over a hole: that is a minute at least.
    if (last && x.start - last.end < MINUTE) last.end = x.end;
    else out.push({ ...x });
  }
  return unionOf(out.map((x) => ({ start: onMinute(x.start), end: onMinute(x.end) }))).map((x) => ({ start: x.start, seconds: (x.end - x.start) / 1000 }));
}

export const piecesSeconds = (pieces: readonly Piece[]): number => pieces.reduce((a, p) => a + p.seconds, 0);

/** The pieces ended at `to` (whole minutes): those past it go, the one across it ends there; a later end runs the last one on. */
export function endedAt(pieces: readonly Piece[], to: number): Piece[] {
  const kept = pieces.filter((p) => p.start < to);
  return kept.map((p, i) => {
    const end = p.start + p.seconds * 1000;
    return { start: p.start, seconds: (Math.min(i === kept.length - 1 && kept.length === pieces.length ? to : end, to) - p.start) / 1000 };
  });
}

/** Why a hole is refused: not on whole minutes (or under one), after now, where the timer did not run, nothing left to log, too many. */
export type CutRefusal = "minute" | "future" | "outside" | "whole" | "tooMany";

/**
 * The holes as the timer keeps them, or why they are refused: each on whole
 * minutes, in the past and on time the timer ran (`ran`, up to now); the ones
 * that overlap or touch are one. At least a minute must be left to log, in at
 * most MAX_PIECES pieces.
 */
export function checkCuts(asked: readonly CutInput[], ran: readonly Interval[], now: number): { cuts: TimerCut[] } | { refused: CutRefusal } {
  if (asked.length === 0) return { cuts: [] };
  const spans = unionOf(ran);
  if (spans.length === 0) return { refused: "outside" };
  const from = floorMinute(spans[0].start);
  const to = ceilMinute(spans[spans.length - 1].end);
  for (const c of asked) {
    if (c.from % MINUTE !== 0 || c.to % MINUTE !== 0 || c.to - c.from < MINUTE) return { refused: "minute" };
    if (c.to > now) return { refused: "future" };
    if (c.from < from || c.to > to || measured(intervalOf(c), spans).seconds <= 0) return { refused: "outside" };
  }
  const cuts = unionOf(intervalsOf(asked)).map((c) => measured(c, spans));
  const pieces = piecesOf(spans, cuts);
  if (piecesSeconds(pieces) < 60) return { refused: "whole" };
  if (cuts.length > MAX_CUTS || pieces.length > MAX_PIECES) return { refused: "tooMany" };
  return { cuts };
}

/**
 * The holes after the timer's runs changed (its end trimmed, moved onto
 * another timer): each kept to the runs it still lies on, gone when none.
 */
export function recutTo(cuts: readonly CutInput[], ran: readonly Interval[]): TimerCut[] {
  const spans = unionOf(ran);
  return unionOf(intervalsOf(cuts)).flatMap((c) => {
    const on = within(spans, c.start, c.end);
    if (on.length === 0) return [];
    const cut = measured({ start: Math.max(c.start, floorMinute(on[0].start)), end: Math.min(c.end, ceilMinute(on[on.length - 1].end)) }, spans);
    return cut.seconds > 0 ? [cut] : [];
  });
}

/** The holes inside [from, to] and the parts of them outside it, on the same runs. */
export function cutsAcross(cuts: readonly TimerCut[], from: number, to: number, ran: readonly Interval[]): { inside: Interval[]; outside: TimerCut[] } {
  const all = intervalsOf(cuts);
  const spans = unionOf(ran);
  return { inside: within(all, from, to), outside: without(all, [{ start: from, end: to }]).map((c) => measured(c, spans)).filter((c) => c.seconds > 0) };
}
