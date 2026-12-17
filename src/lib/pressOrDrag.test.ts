import { describe, expect, it } from "vitest";
import { DRAG_SLOP } from "@/modules/hit";
import { pressOrDrag } from "./pressOrDrag";

const at = (clientX: number, clientY: number, buttons = 1, button = 0) => ({ button, buttons, clientX, clientY });

describe("pressOrDrag", () => {
  it("a press that stays within the slop is a click", () => {
    const g = pressOrDrag();
    g.down(at(10, 10));
    expect(g.move(at(10 + DRAG_SLOP, 10))).toBe(false);
    expect(g.move(at(13, 14))).toBe(false);
    g.end();
    expect(g.click(1)).toBe(true);
  });

  it("past the slop it is a drag, started once, and the click after it is swallowed", () => {
    const g = pressOrDrag();
    g.down(at(10, 10));
    expect(g.move(at(10, 10 + DRAG_SLOP + 1))).toBe(true);
    expect(g.move(at(40, 40))).toBe(false);
    g.end();
    expect(g.click(1)).toBe(false);
    // Only that click: the next one acts.
    g.down(at(10, 10));
    g.end();
    expect(g.click(1)).toBe(true);
  });

  it("a drag whose release never came (the native drag ate it) is forgotten at the next press", () => {
    const g = pressOrDrag();
    g.down(at(0, 0));
    expect(g.move(at(30, 0))).toBe(true);
    g.down(at(5, 5));
    g.end();
    expect(g.click(1)).toBe(true);
  });

  it("the keyboard always acts, even right after a drag", () => {
    const g = pressOrDrag();
    g.down(at(0, 0));
    expect(g.move(at(30, 0))).toBe(true);
    expect(g.click(0)).toBe(true);
  });

  it("a cancelled press or one whose button went up elsewhere never drags", () => {
    const g = pressOrDrag();
    g.down(at(0, 0));
    g.end();
    expect(g.move(at(30, 0))).toBe(false);
    g.down(at(0, 0));
    expect(g.move(at(30, 0, 0))).toBe(false);
    expect(g.move(at(60, 0))).toBe(false);
    expect(g.click(1)).toBe(true);
  });

  it("only the primary button presses", () => {
    const g = pressOrDrag();
    g.down(at(0, 0, 2, 2));
    expect(g.move(at(30, 0, 2))).toBe(false);
    expect(g.click(1)).toBe(true);
  });
});
