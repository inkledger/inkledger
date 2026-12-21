import { describe, expect, it } from "vitest";
import { ownerRepoKey } from "./repoKey";

describe("owner/repo#12 keys", () => {
  const k = ownerRepoKey("Forge");

  it("are read, normalized and turned into the issue's path", () => {
    expect(k.normalizeKey(" acme/web.app#12 ")).toBe("acme/web.app#12");
    for (const text of ["acme/web", "web#12", "acme/web#x", "-a/web#1", "a/b/c#1"]) expect(k.normalizeKey(text)).toBeNull();
    expect(k.parts("acme/web#12")).toEqual({ owner: "acme", repo: "web", number: 12 });
    expect(k.issuePath("acme/web#12")).toBe("/repos/acme/web/issues/12");
  });

  it("anything else is refused in the service's name", () => {
    expect(() => k.issuePath("APP-12")).toThrow("Not a Forge issue key: APP-12");
  });
});
