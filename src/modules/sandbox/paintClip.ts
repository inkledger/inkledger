// A view drawn over the page (OVER_PAGE_SLOTS) keeps its frame to where it shows something. WebKit on
// macOS gives the wheel to a frame under the pointer whatever its pointer-events (a frame over the whole
// window: no column of the page scrolls); a clip-path takes the rest of the frame out of its way. The
// frame tells where it paints (its bootstrap); the clip grows at once and shrinks only once that has held
// SHRINK_MS, so what it draws is never cut while it moves (a new spot is told a frame after it is drawn).

export type Area = readonly [left: number, top: number, right: number, bottom: number];

/** Room kept around what it paints (CSS px): a shadow, antialiasing, a frame's lag. */
export const PAINT_MARGIN = 24;
/** How long a smaller area must hold before the clip shrinks to it. */
export const SHRINK_MS = 400;

/**
 * Nothing shown: all but its top left pixel clipped away. Never all of it: a frame with nothing left on
 * screen may get no animation frames (a browser throttles it), and a module drawing in one would never
 * show again.
 */
export const CLIP_NONE = "polygon(0px 0px, 1px 0px, 1px 1px, 0px 1px)";

export const clipOf = (a: Area | null): string =>
  a ? `polygon(${a[0]}px ${a[1]}px, ${a[2]}px ${a[1]}px, ${a[2]}px ${a[3]}px, ${a[0]}px ${a[3]}px)` : CLIP_NONE;

const grow = (a: Area): Area => [a[0] - PAINT_MARGIN, a[1] - PAINT_MARGIN, a[2] + PAINT_MARGIN, a[3] + PAINT_MARGIN];
const union = (a: Area | null, b: Area | null): Area | null =>
  !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const same = (a: Area | null, b: Area | null) => a === b || (!!a && !!b && a.every((v, i) => v === b[i]));

/**
 * The clip of one frame: `apply` sets it (one write a frame at most). Until the frame first tells where
 * it paints, nothing is clipped (what it draws first is never cut).
 */
export function createPaintClip(
  apply: (clip: string) => void,
  o: { frame?: (fn: () => void) => number; cancelFrame?: (id: number) => void; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout } = {},
) {
  const frame = o.frame ?? (fn => requestAnimationFrame(fn));
  const cancelFrame = o.cancelFrame ?? (id => cancelAnimationFrame(id));
  const setTimer = o.setTimer ?? setTimeout;
  const clearTimer = o.clearTimer ?? clearTimeout;
  let told = false;
  /** The area clipped to now, and the one it is told to. */
  let shown: Area | null = null;
  let target: Area | null = null;
  let written: string | null = null;
  let pending = 0;
  let shrink: ReturnType<typeof setTimeout> | null = null;
  const write = () => {
    pending = 0;
    const clip = clipOf(shown);
    if (clip !== written) apply((written = clip));
  };
  const schedule = () => {
    if (!pending) pending = frame(write);
  };
  return {
    /** Where the frame paints now (its own px), null for nowhere. */
    paint(area: Area | null) {
      target = area ? grow(area) : null;
      const before = told ? shown : null;
      told = true;
      // Grown at once (what it draws now is never cut), never shrunk until it holds.
      shown = union(before, target);
      if (shrink) clearTimer(shrink);
      shrink = same(shown, target)
        ? null
        : setTimer(() => {
            shrink = null;
            shown = target;
            schedule();
          }, SHRINK_MS);
      schedule();
    },
    dispose() {
      if (pending) cancelFrame(pending);
      if (shrink) clearTimer(shrink);
      pending = 0;
      shrink = null;
    },
  };
}
