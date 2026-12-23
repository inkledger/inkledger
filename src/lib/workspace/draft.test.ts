import { describe, expect, it } from "vitest";
import type { ResolvedPlacement } from "@contracts/workspace/model";
import { afterAdding, isChanged } from "./draft";

const card = (patchId: string) => ({ patch: { patchId }, reason: patchId });

describe("a suggestion added to the draft", () => {
  // The card stayed with its button on: a second press added the same change again.
  it("leaves the list once added", () => {
    expect(afterAdding([card("a"), card("b")], card("a"), true)).toEqual([card("b")]);
  });

  it("stays to add again when the draft refused it", () => {
    expect(afterAdding([card("a"), card("b")], card("a"), false)).toEqual([card("a"), card("b")]);
  });
});

describe("a block placed otherwise than applied", () => {
  const placed = { anchorId: "dashboard.tasks", areaId: "dashboard.primary", order: 0, visible: true, variant: "default", pinned: false } as unknown as ResolvedPlacement;
  // The canvas dot, the toolbar's count and the planner's list of changes read one rule.
  it("is changed by any of where, order, visibility, variant or pin, and when new", () => {
    expect(isChanged(placed, [placed])).toBe(false);
    for (const change of [{ areaId: "dashboard.secondary" }, { order: 1 }, { visible: false }, { variant: "compact" }, { pinned: true }]) {
      expect(isChanged({ ...placed, ...change } as ResolvedPlacement, [placed])).toBe(true);
    }
    expect(isChanged(placed, [])).toBe(true);
  });
});
