// The static demo's move of recorded dates (the tests run in Europe/Rome): wall clock to wall
// clock, so a day's bounds and a worklog's hour stay put across a daylight-saving change.
import { describe, expect, it } from "vitest";
import { demoMoment } from "./clock";
import { backward, forward, shifted, type Shift } from "./shift";

// Recorded on Wednesday 16 Dec 2026 at 16:40 in Etc/GMT-7 (UTC+7, no daylight saving).
const OFFSET = 7 * 60;
const recordedAt = Date.UTC(2026, 11, 16, 16 - 7, 40);
const recordedWall = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 7, m);

describe("demo dates", () => {
  it("lands on the recorded weekday and hour in the visitor's week, summer time or not", () => {
    // A visitor on Thursday 8 April 2027 (Rome in summer time, UTC+2): the Wednesday of that week.
    const { now, shift } = demoMoment(recordedAt, OFFSET, new Date(2027, 3, 8, 10, 0).getTime());
    expect(new Date(now)).toEqual(new Date(2027, 3, 7, 16, 40));
    expect(shift.days % 7).toBe(0);
    // A worklog at 14:00 there is at 14:00 here; a day's bounds are midnight to midnight.
    expect(new Date(forward(recordedWall(16, 14), shift))).toEqual(new Date(2027, 3, 7, 14, 0));
    expect(backward(new Date(2027, 3, 7).getTime(), shift)).toBe(recordedWall(16, 0));
  });

  it("finds a week that crosses the change in what was recorded for a whole week", () => {
    // Rome moves to summer time on Sunday 28 March 2027: that week is an hour shorter here.
    const { shift } = demoMoment(recordedAt, OFFSET, new Date(2027, 2, 24, 12, 0).getTime());
    const asked = { from: new Date(2027, 2, 22).toISOString(), to: new Date(2027, 2, 29).toISOString() };
    expect(shifted(asked, shift, -1)).toEqual({ from: new Date(recordedWall(14, 0)).toISOString(), to: new Date(recordedWall(21, 0)).toISOString() });
  });

  it("moves an answer forward and its input back to the same instants", () => {
    const shift: Shift = { days: 14, offsetMinutes: OFFSET, around: recordedAt };
    for (const t of [recordedWall(14, 9, 15), recordedWall(16, 23, 59), recordedWall(20, 0)]) expect(backward(forward(t, shift), shift)).toBe(t);
    expect(shifted({ day: "2026-12-16", at: new Date(recordedWall(16, 9)) }, shift, 1)).toEqual({ day: "2026-12-30", at: new Date(2026, 11, 30, 9, 0) });
  });
});
