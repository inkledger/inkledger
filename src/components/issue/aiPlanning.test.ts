// The issue's old analyses, read only: nothing at all without one; the newest with its verdict and
// how it was made, the earlier ones folded; no way to ask for, stop or publish one. And the words
// for why a run ended without a plan, which old chat lines still say.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { AiAnalysisView, AiPlanningState } from "@contracts/aiPlanning";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";
import { problemKey, refusedLines } from "./aiPlanningText";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.stubGlobal("window", fakeWindow());

const { default: AiPlanningSection } = await import("./AiPlanningSection");

const analysis = (over: Partial<AiAnalysisView> = {}): AiAnalysisView => ({
  id: 7,
  issueKey: "APP-101",
  trigger: "manual",
  payMode: "simulator",
  model: "simulator",
  playbookVersion: 1,
  version: 2,
  requestedBy: "Ada Example",
  askedBy: null,
  finishedAt: Date.UTC(2026, 11, 4, 9, 1),
  publishedAt: null,
  publishedBy: null,
  result: {
    summary: "Add a range estimate to the issue page.",
    feasibility: { verdict: "risky", why: "One query is new." },
    limits: ["Small projects get no range."],
    regressions: [{ area: "Issue page", risk: "Slower first paint.", likelihood: "low", mitigation: "Load it lazily." }],
    steps: [{ title: "Query closed issues", files: ["api/queries/estimates.ts"] }],
    testsToAdd: [],
    openQuestions: ["Which statuses count?"],
    filesRead: ["api/queries/issues.ts"],
    confidence: "medium",
  },
  ...over,
});

const state = (over: Partial<AiPlanningState> = {}): AiPlanningState => ({ current: analysis(), earlier: [], changedSince: false, ...over });

const draw = () => renderToString(createElement(AiPlanningSection, { issueKey: "APP-101", connectionId: 1 }));

beforeEach(() => {
  for (const k of Object.keys(queries)) delete queries[k];
});

describe("why a run ended without a plan", () => {
  it("its error, a refusal found when it was to run, a plain stop, or general words", () => {
    expect(problemKey({ status: "failed", errorCode: "badOutput" })).toBe("pages.aiPlanning.error.badOutput");
    expect(problemKey({ status: "failed", errorCode: "noDesktop" })).toBe("pages.aiPlanning.refusal.noDesktop");
    expect(problemKey({ status: "cancelled", errorCode: null })).toBe("pages.aiPlanning.error.cancelled");
    expect(problemKey({ status: "cancelled", errorCode: "scopeGone" })).toBe("pages.aiPlanning.error.scopeGone");
    expect(problemKey({ status: "failed", errorCode: "somethingNew" })).toBe("pages.aiPlanning.error.unknown");
    expect(t(problemKey({ status: "failed", errorCode: "slow" }))).toBe("the model took too long to answer");
  });

  it("the lines of a list the server refused, from its fields", () => {
    expect(refusedLines({ data: { fields: { "denyGlobs.2": "x", "denyGlobs.0": "x", addendum: "x" } } }, "denyGlobs")).toEqual([1, 3]);
    expect(refusedLines({ data: { fields: { denyGlobs: "x" } } }, "denyGlobs")).toEqual([0]);
    expect(refusedLines(new Error("no"), "denyGlobs")).toEqual([]);
  });
});

describe("the issue's old analyses", () => {
  it("nothing while unknown, nor without an analysis", () => {
    expect(draw()).toBe("");
    queries["aiPlanning.get"] = { data: state({ current: null }) };
    expect(draw()).toBe("");
  });

  it("a plan: verdict, confidence, summary, how it was made, its parts folded; nothing to ask for", () => {
    queries["aiPlanning.get"] = { data: state({ current: analysis({ trigger: "assigned" }), earlier: [analysis({ id: 3, version: 1, finishedAt: Date.UTC(2026, 10, 1) })], changedSince: true }) };
    const html = draw();
    expect(html).toContain("Risky");
    expect(html).toContain("Confidence: medium");
    expect(html).toContain("The issue changed since");
    expect(html).toContain("Add a range estimate to the issue page.");
    expect(html).toMatch(/the simulator · simulator · playbook v1 · version 2 · .+ · on assignment to Ada Example/);
    for (const part of ["Limits", "What could break", "Steps", "Open questions", "Files read", "Earlier versions"]) expect(html).toContain(part);
    expect(html).not.toContain("Tests to add");
    expect(html).not.toMatch(/Analyse|Publish|Stop analysis/);
  });
});
