import { OVERLAP_TOLERANCE_MS } from "@contracts/placement";

/** One stretch of an item's band: [from, to) in ms, and its share of the lane height (fractions, top down). */
export type BandPart = { from: number; to: number; top: number; bottom: number };

/** An item on the day's band: its drawn span, its lane among its group's, and its stepped shape. */
export type Band<T> = { item: T; from: number; to: number; lane: number; lanes: number; parts: BandPart[] };

type Item = { start: Date; seconds: number };

/** How much of the height two parts of one shape share at a step, at least (a few pixels of a 14 rem band). */
const MIN_JOIN = 0.025;

/**
 * Items done at the same time share the lane's height as one continuous band.
 * An item alone fills the whole height; while others run with it the height is
 * split between them for exactly that stretch, and it grows back when alone
 * again. Each item keeps its place in the stack (the first-fit lane taken at
 * its start: the earlier ones on top), and its parts always join (each one
 * overlaps the next vertically), so its shape is a single stepped outline.
 *
 * Overlaps within the tolerance (pieces rounded to the minute) are touches,
 * not parallel work: the earlier item ends where the later starts.
 * `minMs` stretches very short items so they stay visible, within the time
 * they share (see below); the layout counts the stretched span, so the band
 * still tiles.
 */
export function bandsOf<T extends Item>(items: T[], { minMs = 0 }: { minMs?: number } = {}): Band<T>[] {
  const real = items.map(item => ({ from: item.start.getTime(), to: item.start.getTime() + item.seconds * 1000 }));
  const spans = items.map((item, i) => {
    const { from, to } = real[i];
    // Stretched, but never into time it doesn't share: not past what it runs with (it would be alone there, a
    // block in the future for a timer just started beside another), nor into an entry starting after it.
    const others = real.filter((_, j) => j !== i);
    const shared = others.filter(o => o.from < to && o.to > from);
    const runsWith = shared.length > 0 ? Math.max(to, ...shared.map(o => o.to)) : Infinity;
    const next = Math.min(...others.filter(o => o.from >= to).map(o => o.from));
    return { item, i, from, to: Math.max(to, Math.min(from + minMs, runsWith, next)), lane: 0, group: 0, parts: [] as BandPart[] };
  });
  // A touch within the tolerance: the earlier one ends at the later one's start.
  for (const a of spans)
    for (const b of spans)
      if (b.from > a.from && b.from < a.to && b.to >= a.to && a.to - b.from <= OVERLAP_TOLERANCE_MS) a.to = b.from;

  // First-fit lanes by start (input order on ties): optimal for intervals, so a group's lane
  // count is the most items it ever runs at once.
  const order = [...spans].sort((a, b) => a.from - b.from || a.i - b.i);
  const groups: (typeof spans)[] = [];
  const laneEnds: number[] = [];
  let groupEnd = -Infinity;
  for (const s of order) {
    if (s.from >= groupEnd || groups.length === 0) {
      groups.push([]);
      laneEnds.length = 0;
    }
    const free = laneEnds.findIndex(end => s.from >= end);
    s.lane = free < 0 ? laneEnds.length : free;
    laneEnds[s.lane] = s.to;
    s.group = groups.length - 1;
    groups[groups.length - 1].push(s);
    groupEnd = Math.max(groupEnd, s.to);
  }
  const lanesOfGroup = groups.map(members => Math.max(1, ...members.map(s => s.lane + 1)));

  groups.forEach((members, gi) => {
    const lanes = lanesOfGroup[gi];
    const cuts = [...new Set(members.flatMap(s => [s.from, s.to]))].sort((a, b) => a - b);
    const slices = cuts.slice(1).map((to, k) => {
      const from = cuts[k];
      const active = members.filter(s => s.from <= from && s.to >= to).sort((a, b) => a.lane - b.lane);
      return { from, to, active };
    });
    // Equal shares where the shapes still join; else each keeps at least its own lane's cell.
    const layout = (fair: boolean) =>
      slices.map(({ from, to, active }) => {
        const n = active.length;
        const cut = (k: number) => {
          if (k === 0) return 0;
          if (k === n) return 1;
          const ideal = k / n;
          return fair ? ideal : Math.min(Math.max(ideal, (active[k - 1].lane + 1) / lanes), active[k].lane / lanes);
        };
        return active.map((s, k) => ({ s, part: { from, to, top: cut(k), bottom: cut(k + 1) } }));
      });
    const joins = (placed: ReturnType<typeof layout>) => {
      const last = new Map<number, BandPart>();
      for (const slice of placed)
        for (const { s, part } of slice) {
          const prev = last.get(s.i);
          if (prev && Math.min(prev.bottom, part.bottom) - Math.max(prev.top, part.top) < MIN_JOIN) return false;
          last.set(s.i, part);
        }
      return true;
    };
    const fair = layout(true);
    for (const slice of joins(fair) ? fair : layout(false))
      for (const { s, part } of slice) {
        const prev = s.parts[s.parts.length - 1];
        if (prev && prev.to === part.from && prev.top === part.top && prev.bottom === part.bottom) prev.to = part.to;
        else s.parts.push(part);
      }
  });
  return spans.map(s => ({ item: s.item, from: s.from, to: s.to, lane: s.lane, lanes: lanesOfGroup[s.group], parts: s.parts }));
}

/** The band fills the whole lane height all along. */
export const isWhole = (b: Band<unknown>) => b.parts.every(p => p.top === 0 && p.bottom === 1);

const pct = (n: number) => `${Math.round(n * 10000) / 100}%`;
// A quarter circle in five points: how far from the corner along the edge in and the edge out.
const ARC: [number, number][] = [[1, 0], [0.617, 0.076], [0.293, 0.293], [0.076, 0.617], [0, 1]];

/**
 * The CSS clip-path of a band's stepped shape, in its own box (the item's span
 * × the lane height): the corners of its start and end rounded by `radius` (a
 * CSS length, never more than half an edge), the steps square, and `gap` (a
 * CSS length) between it and the parts stacked over or under it.
 */
export function bandClip(band: Band<unknown>, { radius, gap }: { radius: string; gap: string }): string {
  const span = band.to - band.from || 1;
  type V = { x: number; y: number; inset: -1 | 0 | 1 };
  const xOf = (t: number) => (t - band.from) / span;
  // Inset half the gap off the neighbours' side: down from a top under another part, up from a bottom over one.
  const top = (p: BandPart): V["inset"] => (p.top > 0 ? 1 : 0);
  const bottom = (p: BandPart): V["inset"] => (p.bottom < 1 ? -1 : 0);
  const along: V[] = band.parts.flatMap(p => [
    { x: xOf(p.from), y: p.top, inset: top(p) },
    { x: xOf(p.to), y: p.top, inset: top(p) },
  ]);
  const back: V[] = [...band.parts].reverse().flatMap(p => [
    { x: xOf(p.to), y: p.bottom, inset: bottom(p) },
    { x: xOf(p.from), y: p.bottom, inset: bottom(p) },
  ]);
  // Drop repeated and straight-through points: what is left alternates horizontal and vertical edges.
  const raw = [...along, ...back];
  const pts = raw.filter((v, k) => {
    const p = raw[(k - 1 + raw.length) % raw.length];
    const n = raw[(k + 1) % raw.length];
    if (p.x === v.x && p.y === v.y) return false;
    return !((p.x === v.x && v.x === n.x) || (p.y === v.y && v.y === n.y));
  });
  const half = `(${gap} / 2)`;
  const coord = (v: V, dx: string, dy: string) => {
    const y = v.inset === 0 ? pct(v.y) : `${pct(v.y)} ${v.inset > 0 ? "+" : "-"} ${half}`;
    return `calc(${pct(v.x)}${dx}) calc(${y}${dy})`;
  };
  const term = (k: number, sign: number, r: string) => (k === 0 ? "" : ` ${sign > 0 ? "+" : "-"} ${k} * ${r}`);
  const out = pts.flatMap((v, k) => {
    const p = pts[(k - 1 + pts.length) % pts.length];
    const n = pts[(k + 1) % pts.length];
    const din = { x: Math.sign(v.x - p.x), y: Math.sign(v.y - p.y) };
    const dout = { x: Math.sign(n.x - v.x), y: Math.sign(n.y - v.y) };
    // Clockwise on screen (y down): a right turn is an outer corner. Only the start's and the end's are
    // rounded: at a step the band runs on, it just narrows or widens.
    if (din.x * dout.y - din.y * dout.x <= 0 || (v.x !== 0 && v.x !== 1)) return [coord(v, "", "")];
    const hx = din.x !== 0 ? Math.abs(v.x - p.x) : Math.abs(n.x - v.x);
    const hy = din.y !== 0 ? Math.abs(v.y - p.y) : Math.abs(n.y - v.y);
    const rx = `min(${radius}, ${pct(hx / 2)})`;
    const ry = `min(${radius}, ${pct(hy / 2)})`;
    return ARC.map(([back_, on]) => {
      // Back along the edge in, out along the edge out.
      const dx = din.x !== 0 ? term(back_, -din.x, rx) : term(on, dout.x, rx);
      const dy = din.y !== 0 ? term(back_, -din.y, ry) : term(on, dout.y, ry);
      return coord(v, dx, dy);
    });
  });
  return `polygon(${out.join(", ")})`;
}

/** The band's outline as SVG points in a 100 × 100 box (the focus ring drawn over a stepped shape). */
export function bandOutline(band: Band<unknown>): string {
  const span = band.to - band.from || 1;
  const x = (t: number) => Math.round(((t - band.from) / span) * 10000) / 100;
  const y = (f: number) => Math.round(f * 10000) / 100;
  const along = band.parts.flatMap(p => [`${x(p.from)},${y(p.top)}`, `${x(p.to)},${y(p.top)}`]);
  const back = [...band.parts].reverse().flatMap(p => [`${x(p.to)},${y(p.bottom)}`, `${x(p.from)},${y(p.bottom)}`]);
  return [...along, ...back].join(" ");
}
