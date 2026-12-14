import { describe, expect, it, vi } from "vitest";
import { CLIP_NONE, PAINT_MARGIN, SHRINK_MS, clipOf, createPaintClip } from "./paintClip";

const m = PAINT_MARGIN;
const setup = () => {
  const applied: string[] = [];
  const frames: (() => void)[] = [];
  const clip = createPaintClip(c => applied.push(c), { frame: fn => frames.push(fn), cancelFrame: () => {} });
  const flush = () => frames.splice(0).forEach(fn => fn());
  return { clip, applied, flush };
};

describe("createPaintClip", () => {
  it("clips nothing until the frame tells where it paints, then to that with room around it", () => {
    vi.useFakeTimers();
    const { clip, applied, flush } = setup();
    flush();
    expect(applied).toEqual([]);
    clip.paint([100, 200, 160, 260]);
    flush();
    expect(applied).toEqual([clipOf([100 - m, 200 - m, 160 + m, 260 + m])]);
    vi.useRealTimers();
  });

  it("grows at once to cover the new spot and the old, shrinks to the new one only once it held", () => {
    vi.useFakeTimers();
    const { clip, applied, flush } = setup();
    clip.paint([0, 0, 10, 10]);
    flush();
    clip.paint([500, 500, 510, 510]);
    flush();
    expect(applied.at(-1)).toBe(clipOf([-m, -m, 510 + m, 510 + m]));
    vi.advanceTimersByTime(SHRINK_MS - 1);
    flush();
    expect(applied.at(-1)).toBe(clipOf([-m, -m, 510 + m, 510 + m]));
    vi.advanceTimersByTime(1);
    flush();
    expect(applied.at(-1)).toBe(clipOf([500 - m, 500 - m, 510 + m, 510 + m]));
    vi.useRealTimers();
  });

  it("a move told again before the shrink keeps covering all it crossed until it rests", () => {
    vi.useFakeTimers();
    const { clip, applied, flush } = setup();
    clip.paint([0, 0, 10, 10]);
    clip.paint([100, 0, 110, 10]);
    vi.advanceTimersByTime(SHRINK_MS / 2);
    clip.paint([200, 0, 210, 10]);
    flush();
    expect(applied.at(-1)).toBe(clipOf([-m, -m, 210 + m, 10 + m]));
    vi.advanceTimersByTime(SHRINK_MS);
    flush();
    expect(applied.at(-1)).toBe(clipOf([200 - m, -m, 210 + m, 10 + m]));
    vi.useRealTimers();
  });

  it("nothing painted: the whole frame clipped away once that held; one write a frame, none repeated", () => {
    vi.useFakeTimers();
    const { clip, applied, flush } = setup();
    clip.paint([0, 0, 10, 10]);
    clip.paint([0, 0, 10, 10]);
    flush();
    expect(applied).toHaveLength(1);
    clip.paint(null);
    flush();
    expect(applied).toHaveLength(1);
    vi.advanceTimersByTime(SHRINK_MS);
    flush();
    expect(applied.at(-1)).toBe(CLIP_NONE);
    vi.useRealTimers();
  });

  it("told nothing from the start: clipped away at once (nothing of it to cut)", () => {
    const { clip, applied, flush } = setup();
    clip.paint(null);
    flush();
    expect(applied).toEqual([CLIP_NONE]);
  });
});
