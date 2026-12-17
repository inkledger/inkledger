import { describe, expect, it } from "vitest";
import { versionStateOf } from "./agentWriteAnswer";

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
