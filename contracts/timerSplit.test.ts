import { describe, expect, it } from "vitest";
import { cededOf, clipStretches, groupKey, ownSeconds, splitOf, stretchesOf, timerId, type SplitRun, type SplitShare } from "./timerSplit";
import { issueIdentity } from "./links";
import { groupKey as inboxGroupKey } from "./notificationGroups";

const at = (h: number, m = 0) => Date.UTC(2026, 10, 3, h, m);
const run = (timer: string, from: number, to: number, logged = false): SplitRun => ({ timer, start: from, end: to, logged });
const min = (seconds: number) => seconds / 60;
const A = "1:A-1";
const B = "1:B-1";
const C = "1:C-1";
const FULL = 10000;

describe("stretchesOf", () => {
  it("a timer alone: all of it alone, nothing to share", () => {
    const s = stretchesOf(A, [run(A, at(9), at(10))], []);
    expect(s.alone).toEqual([{ start: at(9), end: at(10) }]);
    expect(s.stretches).toEqual([]);
  });

  it("two timers: the time together is one stretch, all of it each by default", () => {
    const s = stretchesOf(A, [run(A, at(9), at(11)), run(B, at(10, 20), at(11, 30))], []);
    expect(s.alone).toEqual([{ start: at(9), end: at(10, 20) }]);
    expect(s.stretches).toEqual([{ start: at(10, 20), end: at(11), others: [B], recorded: {}, defaultBp: 10000 }]);
    expect(s.order).toEqual([A, B]);
  });

  it("the other's recorded share is noted; the default stays all of it", () => {
    const shares: SplitShare[] = [{ timer: A, start: at(10, 20), end: at(11), bp: 6000 }];
    const s = stretchesOf(B, [run(A, at(9), at(11), true), run(B, at(10, 20), at(11, 30))], shares);
    expect(s.stretches[0]).toMatchObject({ others: [A], recorded: { [A]: 6000 }, defaultBp: 10000 });
    expect(s.alone).toEqual([{ start: at(11), end: at(11, 30) }]);
  });

  it("three timers: all of it each by default, whatever another took", () => {
    const runs = [run(A, at(9), at(10)), run(B, at(9), at(10)), run(C, at(9), at(10))];
    expect(stretchesOf(A, runs, []).stretches[0].defaultBp).toBe(10000);
    const half: SplitShare[] = [{ timer: A, start: at(9), end: at(10), bp: 5000 }];
    expect(stretchesOf(B, runs.map((r) => (r.timer === A ? { ...r, logged: true } : r)), half).stretches[0].defaultBp).toBe(10000);
  });

  it("stretches change where the set of timers beside it changes; two runs of one timer count once", () => {
    const runs = [run(A, at(9), at(12)), run(B, at(9, 30), at(10)), run(B, at(10), at(11)), run(C, at(10, 30), at(11, 30))];
    const s = stretchesOf(A, runs, []);
    expect(s.stretches.map((x) => [x.start, x.end, x.others])).toEqual([
      [at(9, 30), at(10, 30), [B]],
      [at(10, 30), at(11), [B, C]],
      [at(11), at(11, 30), [C]],
    ]);
  });

  it("a logged run of the target is not counted again", () => {
    const s = stretchesOf(A, [run(A, at(9), at(10), true), run(A, at(10), at(11))], []);
    expect(s.alone).toEqual([{ start: at(10), end: at(11) }]);
  });
});

describe("splitOf", () => {
  const together = [run(A, at(9), at(11)), run(B, at(10, 20), at(11, 30))];

  it("A gives itself 60 % of the 40 min with B: 1 h 20 alone + 24 min, placed 9:00–10:44", () => {
    const split = splitOf(A, stretchesOf(A, together, []), { [groupKey([B])]: 6000 }, 2 * 3600);
    expect(min(split.aloneSeconds)).toBe(80);
    expect(split.groups).toEqual([{ key: B, others: [B], seconds: 2400, defaultBp: 10000, bp: 6000, shareSeconds: 1440 }]);
    expect(min(split.toLogSeconds)).toBe(104);
    expect(split.pieces).toEqual([{ start: at(9), seconds: 104 * 60 }]);
  });

  it("B then logs all its time by default (told it counts twice with A's part): 10:20–11:30", () => {
    const shares: SplitShare[] = [{ timer: A, start: at(10, 20), end: at(11), bp: 6000 }];
    const runs = together.map((r) => (r.timer === A ? { ...r, logged: true } : r));
    const split = splitOf(B, stretchesOf(B, runs, shares), {}, 70 * 60);
    expect(split.groups[0].bp).toBe(10000);
    expect(min(split.toLogSeconds)).toBe(70);
    expect(split.pieces).toEqual([{ start: at(10, 20), seconds: 70 * 60 }]);
    expect(split.overBp).toBe(16000);
  });

  it("the timer started later logging first: all its time, where it ran", () => {
    const split = splitOf(B, stretchesOf(B, together, []), {}, 70 * 60);
    expect(split.pieces).toEqual([{ start: at(10, 20), seconds: 70 * 60 }]);
  });

  it("a share given by hand still goes after the earlier timer's part", () => {
    const split = splitOf(B, stretchesOf(B, together, []), { [groupKey([A])]: 5000 }, 70 * 60);
    // A's default (all of it) leaves no room: B's half slides back to fit the stretch's end.
    expect(split.pieces).toEqual([{ start: at(10, 40), seconds: 50 * 60 }]);
  });

  it("a share the other logged mid-run counts on the part it covers", () => {
    // A runs 9-11 unlogged; B ran 9-10 (logged, with its share) and 10-11 (not yet).
    const runs = [run(A, at(9), at(11)), run(B, at(9), at(10), true), run(B, at(10), at(11))];
    const shares: SplitShare[] = [{ timer: B, start: at(9), end: at(10), bp: FULL }];
    expect(splitOf(A, stretchesOf(A, runs, shares), {}, 2 * 3600).overBp).toBe(2 * FULL);
  });

  it("over 100 % together is told, not refused", () => {
    const shares: SplitShare[] = [{ timer: A, start: at(10, 20), end: at(11), bp: 6000 }];
    const runs = together.map((r) => (r.timer === A ? { ...r, logged: true } : r));
    expect(splitOf(B, stretchesOf(B, runs, shares), { [A]: 6000 }, 70 * 60).overBp).toBe(12000);
  });

  it("time the runs don't show (a timer older than them) is alone, and then where it goes can't be told", () => {
    const split = splitOf(A, stretchesOf(A, [run(A, at(10), at(11))], []), {}, 2 * 3600);
    expect(min(split.aloneSeconds)).toBe(120);
    expect(split.pieces).toBeNull();
  });

  it("too many pieces: placed the usual way", () => {
    // B runs ten minutes every half hour, none of it A's: n + 1 pieces of A.
    const beside = (n: number) => [run(A, at(8), at(8, 30 * n + 20)), ...Array.from({ length: n }, (_, i) => run(B, at(8, 20 + 30 * i), at(8, 30 + 30 * i)))];
    const piecesOf = (n: number, max?: number) => splitOf(A, stretchesOf(A, beside(n), []), { [B]: 0 }, (30 * n + 20) * 60, max).pieces;
    expect(piecesOf(4)).toHaveLength(5);
    expect(piecesOf(5)).toBeNull();
    // With holes cut in it: as many as its log takes.
    expect(piecesOf(19, 20)).toHaveLength(20);
    expect(piecesOf(20, 20)).toBeNull();
  });

  it("rounds what to log to the minute, as a stop does", () => {
    const split = splitOf(A, stretchesOf(A, [run(A, at(9), at(9, 10) + 20_000)], []), {}, 610);
    expect(split.toLogSeconds).toBe(600);
  });
});

describe("clipStretches: a log of part of the timer (the interval the user picked)", () => {
  const together = [run(A, at(9), at(11)), run(B, at(10, 20), at(11, 30))];

  it("A logs 9:00-10:40: alone to 10:20, then 20 min with B; the rest of its time is not in it", () => {
    const s = clipStretches(stretchesOf(A, together, []), { from: at(9), to: at(10, 40) });
    expect(s.alone).toEqual([{ start: at(9), end: at(10, 20) }]);
    expect(s.stretches).toEqual([{ start: at(10, 20), end: at(10, 40), others: [B], recorded: {}, defaultBp: FULL }]);
    expect(s.order).toEqual([A, B]);
    expect(min(ownSeconds(s))).toBe(100);
  });

  it("the share given applies to the time with B inside the interval only; alone time counts fully", () => {
    const s = clipStretches(stretchesOf(A, together, []), { from: at(9), to: at(10, 40) });
    const split = splitOf(A, s, { [groupKey([B])]: 6000 }, ownSeconds(s));
    expect(min(split.aloneSeconds)).toBe(80);
    expect(split.groups).toEqual([{ key: B, others: [B], seconds: 1200, defaultBp: FULL, bp: 6000, shareSeconds: 720 }]);
    expect(min(split.toLogSeconds)).toBe(92);
    expect(split.pieces).toEqual([{ start: at(9), seconds: 92 * 60 }]);
  });

  it("the user's case: a timer from 10:42 beside another, stopped 13:10, logged 10:42-13:00: 2 h 18 min, 10 min left", () => {
    const runs = [run(A, at(10, 42), at(13, 10)), run(B, at(11, 30), at(12, 15))];
    const s = stretchesOf(A, runs, []);
    const clipped = clipStretches(s, { from: at(10, 42), to: at(13) });
    const split = splitOf(A, clipped, {}, ownSeconds(clipped));
    expect(min(split.toLogSeconds)).toBe(138);
    expect(min(ownSeconds(s) - ownSeconds(clipped))).toBe(10);
  });

  it("an interval wholly alone: nothing to share in it", () => {
    const s = clipStretches(stretchesOf(A, together, []), { from: at(9), to: at(10) });
    expect(s.stretches).toEqual([]);
    expect(min(splitOf(A, s, {}, ownSeconds(s)).toLogSeconds)).toBe(60);
  });

  it("an interval off the timer's time: nothing of it", () => {
    const s = clipStretches(stretchesOf(A, together, []), { from: at(12), to: at(13) });
    expect([s.alone, s.stretches, ownSeconds(s)]).toEqual([[], [], 0]);
  });

  it("the earlier timer keeps its slice first: the later one's part stays after it, inside the interval", () => {
    // B 9:00-11:00 first; A 10:00-12:00 at half of its time with B, logged 10:00-11:30.
    const runs = [run(B, at(9), at(11)), run(A, at(10), at(12))];
    const s = clipStretches(stretchesOf(A, runs, []), { from: at(10), to: at(11, 30) });
    expect(s.order).toEqual([B, A]);
    const split = splitOf(A, s, { [groupKey([B])]: 5000 }, ownSeconds(s));
    expect(min(split.toLogSeconds)).toBe(60);
    expect(split.pieces).toEqual([{ start: at(10, 30), seconds: 60 * 60 }]);
  });

  it("the time a timer counted that no run shows stays outside any interval", () => {
    const s = clipStretches(stretchesOf(A, [run(A, at(10), at(11))], []), { from: at(9), to: at(12) });
    const split = splitOf(A, s, {}, ownSeconds(s));
    expect(min(split.toLogSeconds)).toBe(60);
    expect(split.pieces).toEqual([{ start: at(10), seconds: 3600 }]);
  });
});

describe("an interval picked is the target's whole", () => {
  it("the user's case: 10:42-13:00 logged all of it, at 100 % of the time with B inside it", () => {
    const runs = [run(A, at(10, 42), at(13, 10)), run(B, at(12, 15), at(13, 40))];
    const clipped = clipStretches(stretchesOf(A, runs, []), { from: at(10, 42), to: at(13) });
    const split = splitOf(A, clipped, {}, ownSeconds(clipped));
    expect(split.groups.map((g) => [g.key, g.bp, min(g.seconds)])).toEqual([[B, FULL, 45]]);
    expect(min(split.toLogSeconds)).toBe(138);
  });

  it("the others give up their unlogged time beside it in the interval, and keep the rest", () => {
    const runs = [run(A, at(10, 42), at(13, 10)), run(B, at(12, 15), at(13, 40)), run(C, at(9), at(11)), run(C, at(12), at(12, 30), true)];
    const within = (w: { from: number; to: number }) => clipStretches(stretchesOf(A, runs, []), w).stretches;
    expect(cededOf(A, runs, within({ from: at(10, 42), to: at(13) }))).toEqual({ [B]: 45 * 60, [C]: 18 * 60 });
  });

  it("where the target did not run (a pause, before its start), the others keep their time", () => {
    // A 9-10 and 11-12, B 9:30-11; the interval 8:30-12 takes B's 9:30-10 only.
    const runs = [run(A, at(9), at(10)), run(A, at(11), at(12)), run(B, at(9, 30), at(11))];
    const within = clipStretches(stretchesOf(A, runs, []), { from: at(8, 30), to: at(12) }).stretches;
    expect(cededOf(A, runs, within)).toEqual({ [B]: 30 * 60 });
  });
});

describe("an issue's identity", () => {
  it("is one text for timers, inbox groups and lookups, no connection written as 0", () => {
    expect(issueIdentity(3, "APP-1")).toBe("3:APP-1");
    expect(issueIdentity(null, "APP-1")).toBe("0:APP-1");
    expect(issueIdentity(undefined, "APP-1")).toBe("0:APP-1");
    expect(timerId(3, "APP-1")).toBe(issueIdentity(3, "APP-1"));
    expect(inboxGroupKey({ connectionId: 3, issueKey: "APP-1" })).toBe(issueIdentity(3, "APP-1"));
  });
});
