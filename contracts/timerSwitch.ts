// A Switch from an earlier moment (a coding agent's start card): the timers running end there and the new
// one starts there. Which moments it may be, by one rule for the card and the server that checks it.
import { minuteSpan } from "./time";

/** The earliest moment all of them ran since: before it, one wasn't running (or its time then is counted already). */
export const switchEarliest = (running: readonly { runningSince: Date }[]): number =>
  Math.max(...running.map((t) => t.runningSince.getTime()));

/**
 * Ended at `at` with `secondsThen` to log (its holes left out), a timer that counts over a minute now
 * would have no whole minute left: a switch would drop it as a passing click. One that counts less is
 * one, whenever it ends.
 */
export const leftWithNothing = (secondsNow: number, at: Date, secondsThen: number): boolean =>
  secondsNow >= 60 && minuteSpan(at, Math.max(0, secondsThen)).seconds === 0;
