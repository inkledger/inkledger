import { issueIdentity } from "./links";
import { roundToMinute } from "./time";

/**
 * Timers run side by side: the time two (or more) of them ran together is
 * shared out between them, by a share each one's log gives (basis points,
 * 10000 = all of it). Shared by the server (what a log takes) and the Log time
 * dialog (what it shows while the shares are edited). Times in ms.
 */

/** A stretch a timer ran (`timer`: its issue id, "connection:KEY"); `logged`: already taken by a log. */
export type SplitRun = { timer: string; start: number; end: number; logged: boolean };
/** The share a timer's log took of a stretch it ran together with others. */
export type SplitShare = { timer: string; start: number; end: number; bp: number };

/** A stretch the target ran with the same others the whole time. */
export type Stretch = {
  start: number;
  end: number;
  /** The other timers running with it, sorted */
  others: string[];
  /** Shares the others' logs already took of it, by timer */
  recorded: Record<string, number>;
  /** The target's share unless changed: all of it (a stop logs the whole time it ran; the user may lower it) */
  defaultBp: number;
};

export type Stretches = {
  /** The target's time with no other timer running */
  alone: { start: number; end: number }[];
  stretches: Stretch[];
  /** Every timer by its first run's start: in a stretch the earlier one's part comes first */
  order: string[];
};

export const FULL_BP = 10000;

const sec = (ms: number) => ms / 1000;

/** A timer's id in a split: its issue on its connection. */
export const timerId = (connectionId: number, issueKey: string) => issueIdentity(connectionId, issueKey);

/** The row a stretch's others make in the dialog ("With VEND-2352"). */
export const groupKey = (others: string[]) => [...others].sort().join("|");

/** The target's unlogged time, cut where the set of timers running beside it changes. */
export function stretchesOf(target: string, runs: SplitRun[], shares: SplitShare[]): Stretches {
  const own = runs.filter((r) => r.timer === target && !r.logged && r.end > r.start);
  const first = new Map<string, number>();
  for (const r of runs) first.set(r.timer, Math.min(first.get(r.timer) ?? Infinity, r.start));
  const order = [...first.keys()].sort((a, b) => first.get(a)! - first.get(b)! || a.localeCompare(b));
  const alone: Stretches["alone"] = [];
  const stretches: Stretch[] = [];
  // Cut where a run or another timer's share starts or ends: a share taken of part of a stretch counts there only.
  const cuts = [...new Set([...runs, ...shares.filter((x) => x.timer !== target)].flatMap((r) => [r.start, r.end]))].sort((a, b) => a - b);
  const recordedOn = (others: string[], start: number, end: number) => {
    const recorded: Record<string, number> = {};
    for (const x of shares) if (x.timer !== target && others.includes(x.timer) && x.start <= start && end <= x.end) recorded[x.timer] = x.bp;
    return recorded;
  };
  const sameShares = (a: Record<string, number>, b: Record<string, number>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  for (let i = 0; i + 1 < cuts.length; i++) {
    const start = cuts[i];
    const end = cuts[i + 1];
    if (!own.some((r) => r.start <= start && end <= r.end)) continue;
    const others = [...new Set(runs.filter((r) => r.timer !== target && r.start <= start && end <= r.end).map((r) => r.timer))].sort();
    if (others.length === 0) {
      const last = alone.at(-1);
      if (last && last.end === start) last.end = end;
      else alone.push({ start, end });
      continue;
    }
    const recorded = recordedOn(others, start, end);
    const last = stretches.at(-1);
    if (last && last.end === start && groupKey(last.others) === groupKey(others) && sameShares(last.recorded, recorded)) {
      last.end = end;
      continue;
    }
    // A stop logs the whole time its timer ran: sharing it out is the user's choice, never the default.
    stretches.push({ start, end, others, recorded, defaultBp: FULL_BP });
  }
  return { alone, stretches, order };
}

/** An interval the user picked for a log of the timer (ms): the rest of its time is not in that log. */
export type SplitWindow = { from: number; to: number };

/**
 * The target's time inside `w` only: its alone time and its stretches cut
 * to the window, the order of the timers and the shares the others' logs
 * took as they were (cutting the runs instead would move where a timer
 * first ran, and so whose slice of a stretch comes first). Shared out by
 * `splitOf` with `ownSeconds` of the result as its tracked seconds: what
 * no run shows is outside any window.
 */
export function clipStretches(s: Stretches, w: SplitWindow): Stretches {
  const cut = <T extends { start: number; end: number }>(xs: T[]) =>
    xs.map((x) => ({ ...x, start: Math.max(x.start, w.from), end: Math.min(x.end, w.to) })).filter((x) => x.end > x.start);
  return { alone: cut(s.alone), stretches: cut(s.stretches), order: s.order };
}

/**
 * An interval the user picked is the target's whole: the other timers' time
 * beside it there (`within`: its stretches in the interval), not logged
 * yet, is no longer theirs; they keep what they ran outside it, and where
 * the target did not run. Seconds each other timer gives up, by timer.
 */
export function cededOf(target: string, runs: SplitRun[], within: { start: number; end: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of runs) {
    if (r.timer === target || r.logged) continue;
    for (const w of within) {
      const inside = Math.min(r.end, w.end) - Math.max(r.start, w.start);
      if (inside > 0) out[r.timer] = (out[r.timer] ?? 0) + sec(inside);
    }
  }
  return out;
}

/** Seconds the target ran in its alone time and stretches (all of each, before any share). */
export const ownSeconds = (s: Stretches) => [...s.alone, ...s.stretches].reduce((a, x) => a + sec(x.end - x.start), 0);

export type SplitGroup = { key: string; others: string[]; seconds: number; defaultBp: number; bp: number; shareSeconds: number };
export type Split = {
  aloneSeconds: number;
  groups: SplitGroup[];
  /** Alone and the shares, rounded to the minute as a stop's */
  toLogSeconds: number;
  /** Shares of every timer on a stretch, the recorded ones and this one's together (above 100 %: counted twice) */
  overBp: number;
  /** Where the target's time goes, tiled with the others' parts; null when it can't be told (no runs, too many pieces) */
  pieces: { start: number; seconds: number }[] | null;
};

/** The most pieces a timer's part is placed in beside others; past them it is one block, placed the usual way. */
const PLACED_PIECES = 5;

/**
 * The target's log with the shares `bpByGroup` gives (a group not given: its
 * default). `trackedSeconds`: the timer's own count, whose part no run shows
 * (a timer older than the runs) is time alone. `maxPieces`: more of them for a
 * timer with holes cut in it, which its log must leave out (contracts/timerCuts.ts).
 */
export function splitOf(target: string, s: Stretches, bpByGroup: Record<string, number>, trackedSeconds: number, maxPieces = PLACED_PIECES): Split {
  const byKey = new Map<string, SplitGroup>();
  for (const x of s.stretches) {
    const key = groupKey(x.others);
    const g = byKey.get(key) ?? { key, others: x.others, seconds: 0, defaultBp: 0, bp: 0, shareSeconds: 0 };
    const seconds = sec(x.end - x.start);
    g.defaultBp = g.seconds + seconds > 0 ? (g.defaultBp * g.seconds + x.defaultBp * seconds) / (g.seconds + seconds) : x.defaultBp;
    g.seconds += seconds;
    byKey.set(key, g);
  }
  const groups = [...byKey.values()];
  let overBp = 0;
  for (const g of groups) {
    g.bp = Math.min(FULL_BP, Math.max(0, bpByGroup[g.key] ?? g.defaultBp));
    g.shareSeconds = (g.seconds * g.bp) / FULL_BP;
  }
  for (const x of s.stretches) {
    const bp = byKey.get(groupKey(x.others))!.bp;
    overBp = Math.max(overBp, bp + Object.values(x.recorded).reduce((a, b) => a + b, 0));
  }
  const runSeconds = s.alone.reduce((a, x) => a + sec(x.end - x.start), 0) + groups.reduce((a, g) => a + g.seconds, 0);
  const shortfall = Math.max(0, trackedSeconds - runSeconds);
  const aloneSeconds = s.alone.reduce((a, x) => a + sec(x.end - x.start), 0) + shortfall;
  const shared = groups.reduce((a, g) => a + g.shareSeconds, 0);
  return {
    aloneSeconds,
    groups,
    toLogSeconds: roundToMinute(aloneSeconds + shared),
    overBp,
    pieces: shortfall >= 60 ? null : piecesOf(target, s, byKey, maxPieces),
  };
}

/** No piece under a minute (a worklog's least): a sliver goes on the piece before it, else on the next one, which starts that much earlier. */
function foldSlivers(pieces: { start: number; seconds: number }[]): { start: number; seconds: number }[] {
  const out: { start: number; seconds: number }[] = [];
  let early = 0;
  for (const p of pieces) {
    const last = out.at(-1);
    if (p.seconds >= 60) {
      out.push({ start: p.start - early * 1000, seconds: p.seconds + early });
      early = 0;
    } else if (last) last.seconds += p.seconds;
    else early += p.seconds;
  }
  // Slivers only: one piece where they begin.
  return out.length === 0 && early > 0 ? [{ start: pieces[0].start, seconds: early }] : out;
}

/** The target's alone time and, in each stretch, its slice after the slices of the timers that started before it. */
function piecesOf(target: string, s: Stretches, byKey: Map<string, SplitGroup>, maxPieces: number): Split["pieces"] {
  const parts: { start: number; end: number }[] = s.alone.map((x) => ({ ...x }));
  for (const x of s.stretches) {
    const mine = byKey.get(groupKey(x.others))!.bp;
    const length = x.end - x.start;
    let offset = 0;
    for (const timer of s.order) {
      if (timer === target) break;
      if (!x.others.includes(timer)) continue;
      offset += ((x.recorded[timer] ?? x.defaultBp) * length) / FULL_BP;
    }
    // After the earlier timers' slices while they all fit in the stretch; past that (shares above 100 %) it slides back to fit.
    const own = (mine * length) / FULL_BP;
    const start = x.start + Math.max(0, Math.min(offset, length - own));
    const end = Math.min(x.end, start + own);
    if (end > start) parts.push({ start, end });
  }
  parts.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const p of parts) {
    const last = merged.at(-1);
    if (last && p.start - last.end < 60_000) last.end = Math.max(last.end, p.end);
    else merged.push({ ...p });
  }
  const pieces = foldSlivers(merged.map((p) => ({ start: Math.round(p.start), seconds: Math.round(sec(p.end - p.start)) })).filter((p) => p.seconds > 0));
  return pieces.length === 0 || pieces.length > maxPieces ? null : pieces;
}
