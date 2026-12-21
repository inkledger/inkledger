import { describe, expect, it } from "vitest";
import { addTo } from "./groups";

describe("addTo", () => {
  it("adds to the list its key has, never to a copy of it, and starts one for a new key", () => {
    const groups = new Map<string, number[]>();
    addTo(groups, "a", 1);
    const first = groups.get("a");
    addTo(groups, "a", 2);
    addTo(groups, "b", 3);
    expect(groups.get("a")).toBe(first);
    expect([...groups]).toEqual([["a", [1, 2]], ["b", [3]]]);
  });
});
