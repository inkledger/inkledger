import { describe, expect, it } from "vitest";
import { pageLabel, parentOf } from "./navHistory";

describe("pageLabel", () => {
  it("names an issue page by its key, decoded", () => {
    expect(pageLabel("/issues/AB%2D1")).toBe("AB-1");
  });

  // A hand-typed URL with a broken escape crashed the whole app shell.
  it("keeps a malformed escape as typed instead of throwing", () => {
    expect(pageLabel("/issues/%E0")).toBe("%E0");
  });

  it("names an issue's board as a board", () => {
    expect(pageLabel("/issues/3/10001/board")).toBe(pageLabel("/board"));
  });
});

describe("parentOf", () => {
  it("an issue's board opened directly goes back to its issue, its key kept", () => {
    expect(parentOf("/issues/3/owner%2Frepo%2312/board", "?k=repo%2312")).toEqual({ path: "/issues/3/owner%2Frepo%2312?k=repo%2312", label: "repo#12" });
    expect(parentOf("/issues/3/10001/board")).toEqual({ path: "/issues/3/10001", label: "Issues" });
  });

  it("an issue goes back to the list", () => {
    expect(parentOf("/issues/3/10001", "?k=APP-1")).toMatchObject({ path: "/issues" });
  });
});
