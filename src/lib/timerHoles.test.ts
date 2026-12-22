import { describe, expect, it } from "vitest";
import { defaultHole, holeRange, momentIn, withHole } from "./timerHoles";

const at = (h: number, m = 0, s = 0, day = 10) => new Date(2026, 10, day, h, m, s).getTime();

describe("a hole typed on a timer", () => {
  it("is offered on the last quarter of an hour, inside the timer", () => {
    expect(defaultHole(holeRange({ ranFrom: new Date(at(9)), pausedAt: null }, at(11, 55, 40)))).toEqual({ from: at(11, 40), to: at(11, 55) });
    // Stopped at 11:54:20: to the minute its log ends at, never past now.
    expect(defaultHole(holeRange({ ranFrom: new Date(at(9)), pausedAt: new Date(at(11, 54, 20)) }, at(15)))).toEqual({ from: at(11, 40), to: at(11, 55) });
    expect(holeRange({ ranFrom: new Date(at(9)), pausedAt: new Date(at(11, 54, 20)) }, at(11, 54, 30)).to).toBe(at(11, 54));
    expect(defaultHole({ from: at(11, 50, 10), to: at(11, 55) })).toEqual({ from: at(11, 52), to: at(11, 55) });
    expect(defaultHole({ from: at(11, 54), to: at(11, 55) })).toBeNull();
  });

  it("a clock time is the one inside the timer, across midnight too", () => {
    const night = { from: at(22), to: at(1, 0, 0, 11) };
    const from = momentIn("23:30", night);
    expect(from).toBe(at(23, 30));
    expect(momentIn("00:15", night, from ?? 0)).toBe(at(0, 15, 0, 11));
    expect(momentIn("00:15", night)).toBe(at(0, 15, 0, 11));
    // Before the start of the hole: the same day, so it reads as an end before its start.
    expect(momentIn("10:00", { from: at(9), to: at(12) }, at(10, 30))).toBe(at(10));
    expect(momentIn("18:00", { from: at(9), to: at(12) })).toBe(at(18));
    expect(momentIn("", night)).toBeNull();
  });

  it("is added, changed in place, taken away", () => {
    const a = { from: at(10), to: at(10, 30) };
    const b = { from: at(11), to: at(11, 15) };
    expect(withHole([b], null, a)).toEqual([a, b]);
    expect(withHole([a, b], 0, { from: at(11, 30), to: at(11, 40) })).toEqual([b, { from: at(11, 30), to: at(11, 40) }]);
    expect(withHole([a, b], 1, null)).toEqual([a]);
  });
});
