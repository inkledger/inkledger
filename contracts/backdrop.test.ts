import { describe, expect, it } from "vitest";
import { backdropHolder, backdropRivals } from "./backdrop";

const mods = [
  { id: "citywindow", slots: ["dashboard-backdrop", "dashboard-action", "settings"] as const },
  { id: "driftglyph", slots: ["dashboard-backdrop", "settings"] as const },
  { id: "stitch", slots: ["dashboard-widget", "settings"] as const },
].map((m) => ({ ...m, slots: [...m.slots] }));

describe("one backdrop at a time", () => {
  it("switching one backdrop on switches the other backdrops off, nothing else", () => {
    expect(backdropRivals(mods, "driftglyph")).toEqual(["citywindow"]);
    expect(backdropRivals(mods, "citywindow")).toEqual(["driftglyph"]);
    expect(backdropRivals(mods, "stitch")).toEqual([]);
    expect(backdropRivals(mods, "unknown")).toEqual([]);
  });
  it("where several still hold it, one draws: the first by id, whatever the order", () => {
    expect(backdropHolder(mods.slice(0, 2))?.id).toBe("citywindow");
    expect(backdropHolder([...mods.slice(0, 2)].reverse())?.id).toBe("citywindow");
    expect(backdropHolder([])).toBeUndefined();
  });
});
