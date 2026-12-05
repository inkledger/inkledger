// Issue planning's section (docs/work/ai-layer.md §8): nothing at all without a scope, an analysis or
// a run; Analyse or the reason it can't run; the run under way said as a status; a plan with its
// verdict and how it was made. And the words for why a run ended without a plan.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { AiAnalysisView, AiPlanningState, AiRunView } from "@contracts/aiPlanning";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";
import { blocker, problemKey, refusedLines, sectionShown } from "./aiPlanningText";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.stubGlobal("window", fakeWindow());

const { default: AiPlanningSection } = await import("./AiPlanningSection");

const run = (over: Partial<AiRunView> = {}): AiRunView => ({
  id: 7,
  issueKey: "DEMO-101",
  issueTitle: "Estimates",
  status: "done",
  trigger: "manual",
  payMode: "simulator",
  provider: "simulator",
  model: "simulator",
  playbookVersion: 1,
  version: 2,
  requestedBy: "Mario Rossi",
  askedBy: null,
  errorCode: null,
  attempts: 1,
  createdAt: Date.UTC(2026, 11, 4, 9),
  startedAt: Date.UTC(2026, 11, 4, 9),
  finishedAt: Date.UTC(2026, 11, 4, 9, 1),
  ...over,
});

const analysis = (over: Partial<AiAnalysisView> = {}): AiAnalysisView => ({
  ...run(),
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

const state = (over: Partial<AiPlanningState> = {}): AiPlanningState => ({
  allowed: true,
  can: { payMode: "simulator" },
  scoped: true,
  current: null,
  active: null,
  lastProblem: null,
  changedSince: false,
  history: [],
  ...over,
});

const draw = () => renderToString(createElement(AiPlanningSection, { issueKey: "DEMO-101", connectionId: 1 }));

beforeEach(() => {
  for (const k of Object.keys(queries)) delete queries[k];
});

describe("why a run ended without a plan", () => {
  it("its error, a refusal found when it was to run, a plain stop, or general words", () => {
    expect(problemKey(run({ status: "failed", errorCode: "badOutput" }))).toBe("pages.aiPlanning.error.badOutput");
    expect(problemKey(run({ status: "failed", errorCode: "noDesktop" }))).toBe("pages.aiPlanning.refusal.noDesktop");
    expect(problemKey(run({ status: "cancelled", errorCode: null }))).toBe("pages.aiPlanning.error.cancelled");
    expect(problemKey(run({ status: "cancelled", errorCode: "scopeGone" }))).toBe("pages.aiPlanning.error.scopeGone");
    expect(problemKey(run({ status: "failed", errorCode: "somethingNew" }))).toBe("pages.aiPlanning.error.unknown");
    expect(problemKey(run({ status: "failed", errorCode: null }))).toBe("pages.aiPlanning.error.unknown");
    // A run waiting to try again carries its last problem.
    expect(problemKey(run({ status: "queued", errorCode: "unreachable" }))).toBe("pages.aiPlanning.error.unreachable");
    expect(t(problemKey(run({ status: "failed", errorCode: "slow" })))).toBe("the model took too long to answer");
  });

  it("what stops asking for one: the caller's refusal first, then no scope", () => {
    expect(blocker(state({ can: { refusal: "noDesktop" }, scoped: false }))).toBe("noDesktop");
    expect(blocker(state({ scoped: false }))).toBe("noScope");
    expect(blocker(state())).toBeNull();
  });

  it("drawn only when allowed with a scope, an analysis or a run", () => {
    expect(sectionShown(false, state())).toBe(false);
    expect(sectionShown(true, undefined)).toBe(false);
    expect(sectionShown(true, state({ allowed: false }))).toBe(false);
    expect(sectionShown(true, state({ scoped: false }))).toBe(false);
    expect(sectionShown(true, state({ scoped: false, current: analysis() }))).toBe(true);
    expect(sectionShown(true, state({ scoped: false, active: run({ status: "queued" }) }))).toBe(true);
  });

  it("the lines of a list the server refused, from its fields", () => {
    expect(refusedLines({ data: { fields: { "denyGlobs.2": "x", "denyGlobs.0": "x", addendum: "x" } } }, "denyGlobs")).toEqual([1, 3]);
    expect(refusedLines({ data: { fields: { denyGlobs: "x" } } }, "denyGlobs")).toEqual([0]);
    expect(refusedLines(new Error("no"), "denyGlobs")).toEqual([]);
  });
});

describe("the issue section", () => {
  it("nothing while unknown, without a scope, an analysis or a run", () => {
    expect(draw()).toBe("");
    queries["aiPlanning.get"] = { data: state({ scoped: false }) };
    expect(draw()).toBe("");
  });

  it("no analysis yet: what one does, how it runs, and Analyse", () => {
    queries["aiPlanning.get"] = { data: state() };
    const html = draw();
    expect(html).toContain("AI planning");
    expect(html).toContain("No analysis yet");
    expect(html).toContain("It runs on the simulator (tests).");
    expect(html).toContain(">Analyse<");
    expect(html).not.toContain("Claude (Anthropic)");
  });

  it("run by Claude: says who reads the issue, never that nothing leaves the network", () => {
    queries["aiPlanning.get"] = { data: state({ can: { payMode: "localClaude" } }) };
    const html = draw();
    expect(html).toContain("The issue and the project&#x27;s code are read by Claude (Anthropic).");
    expect(html).not.toMatch(/leaves|network/i);
  });

  it("can't run: the reason and who to ask, no dead button", () => {
    queries["aiPlanning.get"] = { data: state({ can: { refusal: "noDesktop" } }) };
    let html = draw();
    expect(html).toContain("open the desktop app on your computer first");
    expect(html).not.toContain(">Analyse<");
    queries["aiPlanning.get"] = { data: state({ current: analysis(), scoped: false }) };
    html = draw();
    expect(html).toContain("isn&#x27;t set up for this project");
    expect(html).not.toContain("Re-analyse");
  });

  it("a run under way: said as a status, the section busy, Stop instead of Analyse", () => {
    queries["aiPlanning.get"] = { data: state({ active: run({ status: "running" }) }) };
    const html = draw();
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Analysing the issue and its code…");
    expect(html).toContain("Stop analysis");
    expect(html).not.toContain(">Analyse<");
  });

  it("a plan: verdict, confidence, summary, how it was made, its parts folded; Re-analyse", () => {
    queries["aiPlanning.get"] = { data: state({ current: analysis({ trigger: "assigned" }), changedSince: true, history: [{ id: 3, version: 1, finishedAt: Date.UTC(2026, 10, 1) }] }) };
    const html = draw();
    expect(html).toContain("Risky");
    expect(html).toContain("Confidence: medium");
    expect(html).toContain("The issue changed since");
    expect(html).toContain("Add a range estimate to the issue page.");
    expect(html).toMatch(/the simulator · simulator · playbook v1 · version 2 · .+ · on assignment to Mario Rossi/);
    for (const part of ["Limits", "What could break", "Steps", "Open questions", "Files read", "Earlier versions"]) expect(html).toContain(part);
    expect(html).not.toContain("Tests to add");
    expect(html).toContain("Re-analyse");
  });

  it("the last run ended without a plan: why, in words", () => {
    queries["aiPlanning.get"] = { data: state({ current: analysis(), lastProblem: run({ status: "failed", errorCode: "badOutput" }) }) };
    expect(draw()).toContain("The last analysis ended without a plan: the model&#x27;s answer wasn&#x27;t a usable plan.");
  });
});
