import { describe, expect, it } from "vitest";
import { addDays, dayKey } from "@contracts/time";
import { monthMove } from "./monthMove";

// November 2026 as the calendar draws it: Monday 26 Oct to Sunday 6 Dec, six weeks.
const cells = Array.from({ length: 42 }, (_, i) => ({ date: addDays(new Date(2026, 9, 26), i) }));
const at = (key: string) => cells.findIndex(c => dayKey(c.date) === key);
const outside = (move: ReturnType<typeof monthMove>) => (move && "outside" in move ? dayKey(move.outside) : null);

describe("monthMove", () => {
  it("moves a day or a week inside the calendar", () => {
    expect(monthMove(cells, at("2026-11-11"), "ArrowRight")).toEqual({ index: at("2026-11-12") });
    expect(monthMove(cells, at("2026-11-11"), "ArrowLeft")).toEqual({ index: at("2026-11-10") });
    expect(monthMove(cells, at("2026-11-11"), "ArrowDown")).toEqual({ index: at("2026-11-18") });
    expect(monthMove(cells, at("2026-11-11"), "ArrowUp")).toEqual({ index: at("2026-11-04") });
  });

  it("leads past every edge to the day the arrow names, in the next or previous month", () => {
    expect(outside(monthMove(cells, at("2026-11-30"), "ArrowDown"))).toBe("2026-12-07");
    expect(outside(monthMove(cells, at("2026-12-06"), "ArrowRight"))).toBe("2026-12-07");
    expect(outside(monthMove(cells, at("2026-10-28"), "ArrowUp"))).toBe("2026-10-21");
    expect(outside(monthMove(cells, at("2026-10-26"), "ArrowLeft"))).toBe("2026-10-25");
  });

  it("keeps Home and End inside the week", () => {
    expect(monthMove(cells, at("2026-12-02"), "Home")).toEqual({ index: at("2026-11-30") });
    expect(monthMove(cells, at("2026-12-02"), "End")).toEqual({ index: at("2026-12-06") });
  });

  it("ignores other keys", () => {
    expect(monthMove(cells, 0, "Enter")).toBeNull();
    expect(monthMove([], 0, "ArrowDown")).toBeNull();
  });
});
