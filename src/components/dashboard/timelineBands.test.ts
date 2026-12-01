import { describe, expect, it } from "vitest";
import { bandClip, bandOutline, bandsOf, isWhole, type Band } from "./timelineBands";

const T0 = new Date(2026, 11, 1, 9, 0).getTime();
const at = (min: number) => T0 + min * 60_000;
const item = (id: string, from: number, minutes: number) => ({ id, start: new Date(at(from)), seconds: minutes * 60 });
const byId = <T extends { id: string }>(bands: Band<T>[]) => Object.fromEntries(bands.map(b => [b.item.id, b]));
const shape = (b: Band<unknown>) => b.parts.map(p => [(p.from - T0) / 60_000, (p.to - T0) / 60_000, round(p.top), round(p.bottom)]);
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Every slice of time tiles the height (0 → 1, no gap, no overlap); each item's parts cover its span and join. */
function assertTiles(bands: Band<unknown>[]) {
  const cuts = [...new Set(bands.flatMap(b => b.parts.flatMap(p => [p.from, p.to])))].sort((a, b) => a - b);
  for (let k = 1; k < cuts.length; k++) {
    const mid = (cuts[k - 1] + cuts[k]) / 2;
    const here = bands.flatMap(b => b.parts.filter(p => p.from <= mid && p.to > mid)).sort((a, b) => a.top - b.top);
    if (here.length === 0) continue;
    expect(here[0].top).toBe(0);
    expect(here[here.length - 1].bottom).toBe(1);
    for (let i = 1; i < here.length; i++) expect(here[i].top).toBeCloseTo(here[i - 1].bottom, 9);
  }
  for (const b of bands) {
    if (b.parts.length === 0) continue;
    expect(b.parts[0].from).toBe(b.from);
    expect(b.parts[b.parts.length - 1].to).toBe(b.to);
    for (let i = 1; i < b.parts.length; i++) {
      const [p, q] = [b.parts[i - 1], b.parts[i]];
      expect(q.from).toBe(p.to);
      expect(Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top)).toBeGreaterThan(0);
    }
  }
}

describe("bandsOf", () => {
  it("an item alone fills the whole height", () => {
    const [a] = bandsOf([item("a", 0, 60)]);
    expect(shape(a)).toEqual([[0, 60, 0, 1]]);
    expect(isWhole(a)).toBe(true);
  });

  it("two overlapping items share the height only where they overlap, the earlier on top", () => {
    const { a, b } = byId(bandsOf([item("b", 30, 60), item("a", 0, 60)]));
    expect(shape(a)).toEqual([[0, 30, 0, 1], [30, 60, 0, 0.5]]);
    expect(shape(b)).toEqual([[30, 60, 0.5, 1], [60, 90, 0, 1]]);
    expect([a.lane, b.lane, a.lanes, b.lanes]).toEqual([0, 1, 2, 2]);
  });

  it("three at once split in thirds, and each grows back as the others end", () => {
    const bands = bandsOf([item("a", 0, 120), item("b", 30, 60), item("c", 45, 30)]);
    const { a, b, c } = byId(bands);
    expect(shape(a)).toEqual([[0, 30, 0, 1], [30, 45, 0, 0.5], [45, 75, 0, 0.333], [75, 90, 0, 0.5], [90, 120, 0, 1]]);
    expect(shape(b)).toEqual([[30, 45, 0.5, 1], [45, 75, 0.333, 0.667], [75, 90, 0.5, 1]]);
    expect(shape(c)).toEqual([[45, 75, 0.667, 1]]);
    assertTiles(bands);
  });

  it("items that touch, or overlap within the minute tolerance, stay whole", () => {
    const touching = bandsOf([item("a", 0, 60), item("b", 60, 30)]);
    expect(touching.every(isWhole)).toBe(true);
    const rounded = byId(bandsOf([item("a", 0, 60.5), item("b", 60, 30)]));
    expect(shape(rounded.a)).toEqual([[0, 60, 0, 1]]);
    expect(isWhole(rounded.b)).toBe(true);
    expect(rounded.b.lanes).toBe(1);
  });

  it("keeps each item's place in the stack: b stays under, c takes the place a left on top", () => {
    const { a, b, c } = byId(bandsOf([item("a", 0, 60), item("b", 10, 100), item("c", 70, 20)]));
    // a ends, b fills alone, then c joins in a's lane: b never moves over anything.
    expect(shape(a)[1]).toEqual([10, 60, 0, 0.5]);
    expect(shape(b)).toEqual([[10, 60, 0.5, 1], [60, 70, 0, 1], [70, 90, 0.5, 1], [90, 110, 0, 1]]);
    expect(shape(c)).toEqual([[70, 90, 0, 0.5]]);
  });

  it("a short item is stretched to the minimum and the band still tiles", () => {
    const bands = bandsOf([item("a", 0, 60), item("b", 20, 1)], { minMs: 5 * 60_000 });
    const { b } = byId(bands);
    expect([(b.from - T0) / 60_000, (b.to - T0) / 60_000]).toEqual([20, 25]);
    assertTiles(bands);
  });

  it("a timer just started beside another is never stretched past it (no block alone in the future)", () => {
    // Both run until now (minute 30): the young one is 2 minutes old, the minimum is 5.
    const { e, f } = byId(bandsOf([item("e", 0, 30), item("f", 28, 2)], { minMs: 5 * 60_000 }));
    expect(shape(e)).toEqual([[0, 28, 0, 1], [28, 30, 0, 0.5]]);
    expect(shape(f)).toEqual([[28, 30, 0.5, 1]]);
    // Alone, a short one is stretched, but not into the next entry.
    const { s } = byId(bandsOf([item("s", 0, 1), item("n", 3, 30)], { minMs: 5 * 60_000 }));
    expect(shape(s)).toEqual([[0, 3, 0, 1]]);
  });

  it("when equal shares would break a shape in two, each keeps its own lane's cell", () => {
    // Four at once, then the top two end together: equal shares would move x from [1/2, 3/4] to [0, 1/2],
    // touching only at a point. Instead x keeps its lane's cell (the third of four) and d below it.
    const bands = bandsOf([item("a", 0, 60), item("b", 0, 60), item("x", 0, 120), item("d", 30, 90)]);
    const { x, d } = byId(bands);
    expect(shape(x)).toEqual([[0, 30, 0.5, 1], [30, 60, 0.5, 0.75], [60, 120, 0, 0.75]]);
    expect(shape(d)).toEqual([[30, 120, 0.75, 1]]);
    assertTiles(bands);
  });

  it("three running and a fourth joining keep equal shares (their steps still join)", () => {
    const { a, b, c, d } = byId(bandsOf([item("a", 0, 60), item("b", 0, 60), item("c", 0, 60), item("d", 30, 30)]));
    expect([a, b, c].map(s => shape(s)[1])).toEqual([[30, 60, 0, 0.25], [30, 60, 0.25, 0.5], [30, 60, 0.5, 0.75]]);
    expect(shape(d)).toEqual([[30, 60, 0.75, 1]]);
  });

  it("any mix of items tiles the height and keeps every shape in one piece", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 300; run++) {
      const n = 1 + Math.floor(rnd() * 7);
      const items = Array.from({ length: n }, (_, i) => item(String(i), Math.floor(rnd() * 16) * 15, (1 + Math.floor(rnd() * 8)) * 15));
      assertTiles(bandsOf(items));
    }
  });
});

describe("bandClip", () => {
  const opts = { radius: "6px", inner: "4px", gapX: "2px", gapY: "2px" };
  const points = (b: Band<unknown>) => bandClip(b, opts).slice(8, -1).split(/, (?=calc)/);

  it("rounds the four corners of a whole band and pulls in its start and end, never its top and bottom", () => {
    const [a] = bandsOf([item("a", 0, 60)]);
    const p = points(a);
    expect(p).toHaveLength(20);
    // The top-left corner: half a gap in from the start, on the band's top edge.
    expect(p[0]).toBe("calc(0% + 1 * (2px / 2)) calc(0% + 1 * min(6px, 50%))");
    expect(p.join()).not.toMatch(/calc\(0% [+-] 1 \* \(2px \/ 2\)\) calc\(0% \+ 1 \* \(2px/);
  });

  it("pulls every edge beside a neighbour in by half a gap and rounds the step's corners small", () => {
    const { a } = byId(bandsOf([item("a", 0, 60), item("b", 30, 60)]));
    const p = points(a);
    // Six corners, each a rounded arc: four of the outline's ends, two at the step.
    expect(p).toHaveLength(6 * 5);
    // The step's inner corner (50%, 50%): pulled up and left by half a gap, filled round by the inner radius.
    expect(p).toContain("calc(50% - 1 * (2px / 2) + 1 * min(4px, 25%)) calc(50% - 1 * (2px / 2))");
    expect(p).toContain("calc(50% - 1 * (2px / 2)) calc(50% - 1 * (2px / 2) + 1 * min(4px, 25%))");
  });

  it("gives neighbours two tones: stacked ones, and one starting where the other ends", () => {
    const { a, b, c } = byId(bandsOf([item("a", 0, 60), item("b", 30, 60), item("c", 90, 30)]));
    expect([a.tone, b.tone, c.tone]).toEqual([0, 1, 0]);
  });

  it("draws the outline the focus ring follows", () => {
    const { a } = byId(bandsOf([item("a", 0, 60), item("b", 30, 60)]));
    expect(bandOutline(a)).toBe("0,0 50,0 50,0 100,0 100,50 50,50 50,100 0,100");
  });
});
