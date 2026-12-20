import { describe, expect, it } from "vitest";
import { fieldLines, versionStateOf } from "./agentWriteAnswer";

describe("fieldLines: every field a write sets, on its card", () => {
  it("names each field as asked, else by id, with its value", () => {
    expect(fieldLines({ fields: { customfield_1: "secret text", resolution: { name: "Done" }, labels: ["a", "b"], points: 3 }, fieldNames: { resolution: "Resolution" } })).toEqual([
      "customfield_1: secret text",
      "Resolution: Done",
      "labels: a, b",
      "points: 3",
    ]);
    expect(fieldLines({})).toEqual([]);
  });
});

describe("versionStateOf: what a version's name is in the issue's project, for its card", () => {
  const now = { onIssue: [{ name: "1.0.0" }], project: [{ name: "1.0.0", released: true }, { name: "1.1.0", released: false }, { name: "0.8.0", released: true }], archived: ["0.9.0"] };
  it("reads the name trimmed, in any case", () => {
    expect(versionStateOf(now, " 1.0.0 ")).toBe("set");
    expect(versionStateOf(now, "0.8.0")).toBe("released");
    expect(versionStateOf(now, "1.1.0")).toBe("exists");
    expect(versionStateOf({ ...now, project: [{ name: "Beta", released: false }] }, "beta")).toBe("exists");
    expect(versionStateOf(now, "0.9.0")).toBe("archived");
    expect(versionStateOf(now, "2.0.0")).toBe("new");
  });
  it("is null while the versions are read", () => {
    expect(versionStateOf(undefined, "1.0.0")).toBeNull();
  });
});
