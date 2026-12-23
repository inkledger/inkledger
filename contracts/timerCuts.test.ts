import { describe, expect, it } from "vitest";
import { checkCuts, cutSeconds, cutsAcross, endedAt, MAX_CUTS, parseCuts, piecesOf, piecesSeconds, recutTo, unionOf, without, type CutInput, type Interval } from "./timerCuts";
import { hhmm } from "./time";

const at = (h: number, m = 0, s = 0, day = 10) => new Date(2026, 10, day, h, m, s).getTime();
const run = (a: number, b: number): Interval => ({ start: a, end: b });
const cut = (a: number, b: number): CutInput => ({ from: a, to: b });
const NOW = at(18);
/** "9:00-10:00" */
const shown = (pieces: { start: number; seconds: number }[]) => pieces.map((p) => `${hhmm(new Date(p.start))}-${hhmm(new Date(p.start + p.seconds * 1000))}`);
const made = (asked: CutInput[], ran: Interval[], now = NOW) => {
  const r = checkCuts(asked, ran, now);
  if ("refused" in r) throw new Error(r.refused);
  return r.cuts;
};

describe("intervals", () => {
  it("joins what overlaps or touches, takes holes out", () => {
    expect(unionOf([run(5, 8), run(1, 3), run(3, 4), run(7, 9), run(2, 2)])).toEqual([run(1, 4), run(5, 9)]);
    expect(without([run(0, 10), run(12, 20)], [run(2, 3), run(9, 13), run(19, 30)])).toEqual([run(0, 2), run(3, 9), run(13, 19)]);
  });
});

describe("a timer cut in pieces", () => {
  const ran = [run(at(9), at(11, 55))];

  it("9:00-11:55 with two holes makes three pieces at their clock times", () => {
    const cuts = made([cut(at(11), at(11, 15)), cut(at(10), at(10, 30))], ran);
    expect(cuts.map((c) => c.seconds)).toEqual([1800, 900]);
    const pieces = piecesOf(ran, cuts);
    expect(shown(pieces)).toEqual(["09:00-10:00", "10:30-11:00", "11:15-11:55"]);
    expect(piecesSeconds(pieces) + cutSeconds(cuts)).toBe(10500);
  });

  it("a hole at the start or at the end leaves one piece", () => {
    expect(shown(piecesOf(ran, made([cut(at(9), at(9, 20))], ran)))).toEqual(["09:20-11:55"]);
    expect(shown(piecesOf(ran, made([cut(at(11, 40), at(11, 55))], ran)))).toEqual(["09:00-11:40"]);
  });

  it("overlapping and touching holes are one", () => {
    expect(made([cut(at(10), at(10, 20)), cut(at(10, 20), at(10, 30)), cut(at(10, 5), at(10, 25))], ran)).toEqual([{ ...cut(at(10), at(10, 30)), seconds: 1800 }]);
  });

  it("seconds in the runs: moments are rounded, a sliver under half a minute goes", () => {
    const odd = [run(at(9, 0, 20), at(11, 54, 50))];
    expect(shown(piecesOf(odd, made([cut(at(10), at(10, 30))], odd)))).toEqual(["09:00-10:00", "10:30-11:55"]);
    // Started at 9:00:40: what is left before 9:01 is no minute.
    const late = [run(at(9, 0, 40), at(11))];
    const cuts = made([cut(at(9, 1), at(9, 30))], late);
    expect(shown(piecesOf(late, cuts))).toEqual(["09:30-11:00"]);
    expect(made([cut(at(9), at(9, 30))], late)[0].seconds).toBe(29 * 60 + 20);
  });

  it("across a pause a hole takes only what ran; a pause is a gap of its own", () => {
    const two = [run(at(9), at(10)), run(at(11), at(12))];
    const cuts = made([cut(at(9, 50), at(11, 10))], two);
    expect(cuts[0].seconds).toBe(1200);
    expect(shown(piecesOf(two, cuts))).toEqual(["09:00-09:50", "11:10-12:00"]);
    expect(shown(piecesOf([run(at(9), at(10)), run(at(10, 0, 40), at(11))], []))).toEqual(["09:00-11:00"]);
  });

  it("across midnight a piece keeps its own day", () => {
    const night = [run(at(22), at(1, 0, 0, 11))];
    const pieces = piecesOf(night, made([cut(at(23, 30), at(0, 15, 0, 11))], night, at(2, 0, 0, 11)));
    expect(pieces.map((p) => [p.start, p.seconds])).toEqual([[at(22), 5400], [at(0, 15, 0, 11), 2700]]);
  });
});

describe("holes refused", () => {
  const ran = [run(at(9), at(12))];
  const why = (asked: CutInput[], spans = ran, now = NOW) => {
    const r = checkCuts(asked, spans, now);
    return "refused" in r ? r.refused : null;
  };

  it("says why", () => {
    expect(why([cut(at(9), at(12))])).toBe("whole");
    expect(why([cut(at(9), at(10, 30)), cut(at(10, 30), at(12))])).toBe("whole");
    expect(why([cut(at(11, 30), at(12))], ran, at(11, 50))).toBe("future");
    expect(why([cut(at(8, 30), at(9, 30))])).toBe("outside");
    expect(why([cut(at(11, 30), at(12, 30))])).toBe("outside");
    expect(why([cut(at(10), at(10))])).toBe("minute");
    expect(why([cut(at(10, 0, 30), at(10, 30))])).toBe("minute");
    expect(why([cut(at(10), at(11))], [run(at(9), at(10)), run(at(11), at(12))])).toBe("outside");
    expect(why([cut(at(10), at(11))], [])).toBe("outside");
    expect(why([])).toBeNull();
  });

  it("at most nineteen, twenty pieces", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => cut(at(9, 2 + i * 4), at(9, 3 + i * 4)));
    expect(piecesOf(ran, made(many(MAX_CUTS), ran))).toHaveLength(20);
    expect(why(many(MAX_CUTS + 1))).toBe("tooMany");
  });
});

describe("holes after the runs or the log changed", () => {
  it("an end trimmed: a hole past it goes, one across it ends there", () => {
    const cuts = made([cut(at(10), at(10, 30)), cut(at(11), at(11, 30))], [run(at(9), at(12))]);
    expect(recutTo(cuts, [run(at(9), at(10, 20))])).toEqual([{ ...cut(at(10), at(10, 20)), seconds: 1200 }]);
  });

  it("an interval taken: its holes are settled, the others stay", () => {
    const ran = [run(at(9), at(12))];
    const cuts = made([cut(at(10), at(10, 30)), cut(at(11), at(11, 30))], ran);
    expect(cutsAcross(cuts, at(9), at(11, 10), ran)).toEqual({
      inside: [run(at(10), at(10, 30)), run(at(11), at(11, 10))],
      outside: [{ ...cut(at(11, 10), at(11, 30)), seconds: 1200 }],
    });
  });

  it("an end typed: earlier clips the pieces, later runs the last one on", () => {
    const pieces = piecesOf([run(at(9), at(12))], [cut(at(10), at(10, 30))]);
    expect(shown(endedAt(pieces, at(11)))).toEqual(["09:00-10:00", "10:30-11:00"]);
    expect(shown(endedAt(pieces, at(10, 10)))).toEqual(["09:00-10:00"]);
    expect(shown(endedAt(pieces, at(12, 15)))).toEqual(["09:00-10:00", "10:30-12:15"]);
    expect(endedAt(pieces, at(9))).toEqual([]);
  });

  it("a row that can't be read has no holes", () => {
    expect(parseCuts("[]")).toEqual([]);
    expect(parseCuts("{oops")).toEqual([]);
    expect(parseCuts('[{"from":1},{"from":60000,"to":120000,"seconds":60}]')).toEqual([{ from: 60000, to: 120000, seconds: 60 }]);
  });
});
