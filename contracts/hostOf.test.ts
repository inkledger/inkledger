import { describe, expect, it } from "vitest";
import { hostnameOf, hostOf } from "./hostOf";

describe("a link's host", () => {
  it("is read from a well-formed link, with its port or without", () => {
    expect(hostOf("https://docs.example.com/offline-sync")).toBe("docs.example.com");
    expect(hostOf("https://Jira.Example.com:8443/browse/APP-1")).toBe("jira.example.com:8443");
    expect(hostnameOf("https://Jira.Example.com:8443/browse/APP-1")).toBe("jira.example.com");
  });

  // A remote link the server lets through (^https?://) but URL refuses: once enough to blank the issue page.
  it("is none for what only looks like a link, without throwing", () => {
    for (const link of ["https://", "http://a b", "not a link", "mailto:someone@example.com"]) {
      expect(hostOf(link)).toBeNull();
      expect(hostnameOf(link)).toBeNull();
    }
  });
});
