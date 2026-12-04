// Issue planning (docs/work/ai-layer.md §6–§8), shared by the server and the page: the plan a
// model writes for an issue, a run's life, and what the issue section reads. Plain types only
// (no zod on the client); the server's schema is api/ai/planning/schema.ts.
import type { AiRefusal, PayMode } from "./ai";

/** What starts a run: the issue assigned to someone with automatic planning, a click, the issue's chat (batch 9). */
export const PLANNING_TRIGGERS = ["assigned", "manual", "chat"] as const;
export type PlanningTriggerKind = (typeof PLANNING_TRIGGERS)[number];

/** A run's life: waiting, under way, then one end. "superseded": a newer run replaced it before it ended. */
export const ANALYSIS_STATUSES = ["queued", "running", "done", "failed", "cancelled", "superseded"] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];
export const ACTIVE_STATUSES = ["queued", "running"] as const satisfies readonly AnalysisStatus[];

/** Why a run failed, besides a refusal (contracts/ai.ts AiRefusal) found when it was about to run. */
export const PLANNING_ERRORS = [
  "badOutput",
  "unreachable",
  "slow",
  "credential",
  "rateLimited",
  "noAccess",
  "interrupted",
  "denyViolation",
  "unexpectedTool",
  "timeout",
  "noProgram",
  "noConsent",
  "rootsUnavailable",
  "cliFailed",
  "expired",
  "requesterGone",
  "scopeGone",
  "noLogin",
  "cliOutdated",
  "unassigned",
] as const;
export type PlanningError = (typeof PLANNING_ERRORS)[number];

export type FeasibilityVerdict = "feasible" | "risky" | "blocked";
export type Likelihood = "low" | "medium" | "high";

/** The plan a model writes (playbook api/ai/playbooks/issue-planning). */
export type PlanningResult = {
  summary: string;
  feasibility: { verdict: FeasibilityVerdict; why: string };
  limits: string[];
  regressions: { area: string; risk: string; likelihood: Likelihood; mitigation: string }[];
  steps: { title: string; files: string[] }[];
  testsToAdd: string[];
  openQuestions: string[];
  filesRead: string[];
  confidence: Likelihood;
};

/** A run as the issue section and the Runs list show it (never the key that paid). */
export type AiRunView = {
  id: number;
  issueKey: string;
  issueTitle: string;
  status: AnalysisStatus;
  trigger: PlanningTriggerKind;
  payMode: PayMode;
  provider: string | null;
  model: string | null;
  playbookVersion: number;
  version: number;
  /** The requester's name; null once their account is gone */
  requestedBy: string | null;
  errorCode: string | null;
  attempts: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
};

/** A done run with its plan. */
export type AiAnalysisView = AiRunView & {
  result: PlanningResult;
  publishedAt: number | null;
};

/** aiPlanning.get: everything the issue section needs. */
export type AiPlanningState = {
  /** The caller may use issue planning (permission and policy). */
  allowed: boolean;
  /** How a run asked now would be paid, or why it can't run. */
  can: { payMode: PayMode } | { refusal: AiRefusal };
  /** A scope is set for the issue's project. */
  scoped: boolean;
  /** The newest done analysis. */
  current: AiAnalysisView | null;
  /** The run under way (queued or running). */
  active: AiRunView | null;
  /** The newest run that ended without a plan after the current one (failed or cancelled). */
  lastProblem: AiRunView | null;
  /** The issue changed on its tracker since the current analysis read it. */
  changedSince: boolean;
  /** Earlier done versions, newest first. */
  history: { id: number; version: number; finishedAt: number | null }[];
};

/** A project scope as Settings › AI lists and edits it. */
export type AiScopeView = {
  id: number;
  trackerType: string;
  trackerBase: string;
  projectKey: string;
  denyGlobs: string[];
  addendum: string;
  linkedProjects: string[];
  updatedAt: number;
};

/** A project the admin may scope: from the server's catalogues (no tracker read). */
export type AiScopeCandidate = { trackerType: string; trackerBase: string; projectKey: string; projectName: string };
