import { describe, expect, it } from "vitest";
import { backdropHolder, backdropRivals, showsBackdrop } from "./backdrop";

const mods = [
  { id: "citywindow", slots: ["dashboard-backdrop", "dashboard-action", "settings"] as const },
  { id: "driftglyph", slots: ["dashboard-backdrop", "settings"] as const },
  { id: "stitch", slots: ["dashboard-widget", "settings"] as const },
].map((m) => ({ ...m, slots: [...m.slots] }));

describe("where a backdrop shows", () => {
  it("behind the Dashboard, TODO and Team time; never behind tables, the Board or editors", () => {
    for (const p of ["/", "/todos", "/team", "/todos/"]) expect(showsBackdrop(p)).toBe(true);
    for (const p of ["/board", "/issues", "/timesheet", "/notes", "/settings/store", "/team/x"]) expect(showsBackdrop(p)).toBe(false);
  });
});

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
