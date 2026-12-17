// The static demo's clock: the page lives at the recorded hour of the recorded weekday, in this
// week, and time runs from there. Only `new Date()` and `Date.now()` move; dates the app builds
// from values keep theirs.

const RealDate = Date;

/** Moves the page's "now" by `offsetMs` from here on. Called once, before the app loads. */
export function installDemoClock(offsetMs: number): void {
  class DemoDate extends RealDate {
    constructor(...args: [] | [string | number | Date] | [number, number, number?, number?, number?, number?, number?]) {
      if (args.length === 0) super(RealDate.now() + offsetMs);
      else if (args.length === 1) super(args[0]);
      else super(args[0], args[1], args[2] ?? 1, args[3] ?? 0, args[4] ?? 0, args[5] ?? 0, args[6] ?? 0);
    }

    static override now(): number {
      return RealDate.now() + offsetMs;
    }
  }
  globalThis.Date = DemoDate as DateConstructor;
}

import { forward, type Shift } from "./shift";

/** The recorded moment's wall clock in its own zone (minutes east of UTC). */
const wallClock = (instant: number, offsetMinutes: number) => new RealDate(instant + offsetMinutes * 60_000);

/**
 * Where the demo's "now" falls for a visitor at `realNow`: the recorded weekday and hour, in the
 * week nearest to today, on the visitor's own clock. `shift`: how the recorded data moves.
 */
export function demoMoment(recordedAt: number, recordedOffsetMinutes: number, realNow: number = RealDate.now()): { now: number; offset: number; shift: Shift } {
  const rec = wallClock(recordedAt, recordedOffsetMinutes);
  const recDay = RealDate.UTC(rec.getUTCFullYear(), rec.getUTCMonth(), rec.getUTCDate());
  const today = new RealDate(realNow);
  const todayDay = RealDate.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const weeks = Math.round((todayDay - recDay) / (7 * 86_400_000));
  const days = weeks * 7;
  const shift = { days, offsetMinutes: recordedOffsetMinutes, around: recordedAt };
  const now = forward(recordedAt, shift);
  return { now, offset: now - realNow, shift };
}
