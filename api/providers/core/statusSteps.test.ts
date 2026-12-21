import { describe, expect, it } from "vitest";
import { COMPLETED, completedAfter, OPEN } from "./statusSteps";

describe("tasks only done or not", () => {
  it("are open or completed, natively", () => {
    expect([OPEN, COMPLETED].map((s) => [s.id, s.category, s.source.kind])).toEqual([
      ["open", "todo", "boolean"],
      ["completed", "done", "boolean"],
    ]);
  });

  it("an event that changes nothing makes the history unreadable", () => {
    expect(completedAfter(false, true, "T: completed on a task")).toBe(true);
    expect(completedAfter(true, false, "T: uncompleted on a task")).toBe(false);
    expect(() => completedAfter(true, true, "T: completed on a task")).toThrow("T: completed on a task already so");
  });
});
