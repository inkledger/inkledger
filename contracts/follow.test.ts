import { describe, expect, it } from "vitest";
import { areaOf, proposedArea, type AreaRule } from "./follow";

const rules: AreaRule[] = [
  { statusKey: "10", statusName: "Backlog", area: "parked" },
  { statusKey: "31", statusName: "Risolta", area: "completed" },
];

describe("following a project: areas", () => {
  it("finds a status by its id first, even renamed", () => {
    expect(areaOf({ id: "31", name: "Chiusa" }, rules)).toEqual({ area: "completed", unclassified: false });
  });

  it("then by its name, in any case", () => {
    expect(areaOf({ id: "99", name: "  backlog " }, rules)).toEqual({ area: "parked", unclassified: false });
  });

  it("a status the rules don't know is active, to classify", () => {
    expect(areaOf({ id: "21", name: "In corso" }, rules)).toEqual({ area: "active", unclassified: true });
    expect(areaOf({ id: "21", name: "In corso" }, [])).toEqual({ area: "active", unclassified: true });
  });

  it("proposes by category: backlog parked, done and cancelled completed, the rest active", () => {
    expect(["triage", "backlog", "todo", "doing", "done", "cancelled", null].map(proposedArea)).toEqual(["active", "parked", "active", "active", "completed", "completed", "active"]);
  });
});
