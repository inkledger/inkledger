import { describe, expect, it } from "vitest";
import { isoWeek, isoWeekYear } from "./time";

describe("ISO weeks", () => {
  it("a week across New Year belongs to the year of its Thursday", () => {
    // Friday 1 Jan 2027 is in 2026's week 53; Monday 30 Dec 2024 in 2025's week 1.
    expect([isoWeekYear(new Date(2027, 0, 1)), isoWeek(new Date(2027, 0, 1))]).toEqual([2026, 53]);
    expect([isoWeekYear(new Date(2024, 11, 30)), isoWeek(new Date(2024, 11, 30))]).toEqual([2025, 1]);
    expect([isoWeekYear(new Date(2026, 5, 15)), isoWeek(new Date(2026, 5, 15))]).toEqual([2026, 25]);
  });
});
