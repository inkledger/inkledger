import { describe, expect, it } from "vitest";
import { createdIssueOf } from "./createdIssue";

describe("a coding agent's new issue", () => {
  it("is read from the approved create's result: its key, tracker link and page in the app", () => {
    expect(createdIssueOf({ key: "APP-9", url: "https://t.example/browse/APP-9", connectionId: 3, remoteId: "10042", appPath: "/issues/3/10042?k=APP-9" })).toEqual({
      key: "APP-9",
      url: "https://t.example/browse/APP-9",
      appPath: "/issues/3/10042?k=APP-9",
    });
  });
  it("from an older server (no appPath) still names it, with no app link", () => {
    expect(createdIssueOf({ key: "APP-9", url: null })).toEqual({ key: "APP-9", url: null, appPath: null });
    expect(createdIssueOf({}, "APP-9")).toEqual({ key: "APP-9", url: null, appPath: null });
  });
  it("never links outside the app", () => {
    expect(createdIssueOf({ key: "APP-9", appPath: "//evil.example/x" })?.appPath).toBeNull();
    expect(createdIssueOf({ key: "APP-9", appPath: "https://evil.example/" })?.appPath).toBeNull();
  });
  it("is nothing without a key", () => {
    expect(createdIssueOf(null)).toBeNull();
    expect(createdIssueOf({ url: "x" })).toBeNull();
  });
});
