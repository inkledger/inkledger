// A Switch from an earlier moment (a coding agent's start card): the timers running end there and the new
// one starts there. Which moments it may be, by one rule for the card and the server that checks it.
import { minuteSpan } from "./time";

/** A running timer: when its current stretch began, and where all its time would begin in one piece (that stretch, less what it counted before). */
export type SwitchedTimer = { runningSince: Date; trackedFrom: Date };

/** The earliest moment all of them ran since: before it, one wasn't running (or its time then is counted already). */
export const switchEarliest = (running: readonly Pick<SwitchedTimer, "runningSince">[]): number =>
  Math.max(...running.map((t) => t.runningSince.getTime()));

const secondsAt = (t: SwitchedTimer, at: Date) => Math.floor((at.getTime() - t.trackedFrom.getTime()) / 1000);

/**
 * Ended at `at`, a timer that ran for over a minute would have no whole minute left: a switch would drop
 * it as a passing click. One that ran for less is one, whenever it ends.
 */
export const leftWithNothing = (t: SwitchedTimer, at: Date, now: Date): boolean =>
  secondsAt(t, now) >= 60 && minuteSpan(at, secondsAt(t, at)).seconds === 0;
