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

  it("relations are optional: declared with their method, never claimed by a probe beyond its provider", async () => {
    const base = fakeTracker();
    expect(base.capabilities.relations, "a tracker without them keeps working").toBe(false);
    expect(providerProblems(base)).toEqual([]);
    const declaredOnly = { ...base, capabilities: { ...base.capabilities, relations: true } };
    expect(providerProblems(declaredOnly)).toContain("relations is declared but not implemented");
    const implementedOnly = { ...base, relations: async () => ({ parent: null, children: { items: [], complete: true }, subtasks: [], links: [] }) };
    expect(providerProblems(implementedOnly)).toContain("relations is implemented but not declared");
    expect(providerProblems({ ...implementedOnly, capabilities: declaredOnly.capabilities })).toEqual([]);
    const { trackerProbeExceeds } = await import("./validate");
    const probe = await base.probe({ conn: {} as never, signal: new AbortController().signal, correlationId: "t" });
    expect(trackerProbeExceeds(base.capabilities, { ...probe, capabilities: { ...probe.capabilities, relations: true } })).toContain("relations");
  });

  it("people (oversight) is declared with both its reads, and a probe never claims it when its provider lacks it", async () => {
    const base = fakeTracker();
    expect(base.capabilities.people).toBe(false);
    const declaredOnly = { ...base, capabilities: { ...base.capabilities, people: true } };
    expect(providerProblems(declaredOnly)).toContain("people is declared but not implemented");
    const half = { ...declaredOnly, people: { search: async () => ({ items: [], complete: true }) } };
    expect(providerProblems(half)).toContain("people.issuesOf is declared but not implemented");
    const undeclared = { ...base, people: { search: async () => ({ items: [], complete: true }), issuesOf: async () => ({ items: [], next: null, total: 0 }) } };
    expect(providerProblems(undeclared)).toContain("people is implemented but not declared");
    const { trackerProbeExceeds } = await import("./validate");
    const probe = await base.probe({ conn: {} as never, signal: new AbortController().signal, correlationId: "t" });
    expect(trackerProbeExceeds(base.capabilities, { ...probe, capabilities: { ...probe.capabilities, people: true } })).toContain("people");
  });

  it("release versions are declared with their three operations, and a probe never claims them beyond its provider", async () => {
    const base = fakeTracker();
    expect(base.capabilities.manage.versions ?? false).toBe(false);
    expect(providerProblems(base)).toEqual([]);
    const declaredOnly = { ...base, capabilities: { ...base.capabilities, manage: { ...base.capabilities.manage, versions: true } } };
    expect(providerProblems(declaredOnly)).toContain("manage.addVersion is declared but not implemented");
    const ops = {
      issueVersions: async () => ({ projectId: "1", versions: [], editable: true }),
      versionOptions: async () => [],
      addVersion: async () => ({ version: { id: "1", name: "1.0", released: false, archived: false }, created: false, alreadySet: false }),
    };
    const implementedOnly = { ...base, manage: { ...base.manage, ...ops } };
    expect(providerProblems(implementedOnly)).toContain("manage.addVersion is implemented but not declared");
    expect(providerProblems({ ...implementedOnly, capabilities: declaredOnly.capabilities })).toEqual([]);
    const { trackerProbeExceeds } = await import("./validate");
    const probe = await base.probe({ conn: {} as never, signal: new AbortController().signal, correlationId: "t" });
    expect(trackerProbeExceeds(base.capabilities, { ...probe, capabilities: { ...probe.capabilities, manage: { ...probe.capabilities.manage, versions: true } } })).toContain("manage.versions");
  });
});
