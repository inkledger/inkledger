import { describe, expect, it } from "vitest";
import { fakeTracker } from "../fake/adapter";
import { providerProblems } from "./validate";

describe("provider contract", () => {
  it("status history is declared with its method", () => {
    const base = fakeTracker();
    const declaredOnly = { ...base, capabilities: { ...base.capabilities, statusHistory: true } };
    expect(providerProblems(declaredOnly)).toContain("statusHistory is declared but not implemented");
    const implementedOnly = { ...base, statusHistory: async () => [] };
    expect(providerProblems(implementedOnly)).toContain("statusHistory is implemented but not declared");
    expect(providerProblems({ ...implementedOnly, capabilities: declaredOnly.capabilities })).toEqual([]);
  });

  it("a container feed is declared with its method, and a probe never claims one its provider lacks", async () => {
    const without = fakeTracker([], { containerFeed: false });
    const declaredOnly = { ...without, capabilities: { ...without.capabilities, containerFeed: true } };
    expect(providerProblems(declaredOnly)).toContain("containerFeed is declared but not implemented");
    const base = fakeTracker();
    const implementedOnly = { ...base, capabilities: { ...base.capabilities, containerFeed: false } };
    expect(providerProblems(implementedOnly)).toContain("containerFeed is implemented but not declared");
    expect(providerProblems(base)).toEqual([]);
    const { trackerProbeExceeds } = await import("./validate");
    const probe = await without.probe({ conn: {} as never, signal: new AbortController().signal, correlationId: "t" });
    expect(trackerProbeExceeds(without.capabilities, { ...probe, capabilities: { ...probe.capabilities, containerFeed: true } })).toContain("containerFeed");
  });
});
