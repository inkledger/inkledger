// Issue planning (docs/work/ai-layer.md §6–§8), shared by the server and the page: the plan a
// model writes for an issue, a run's life, and what the issue section reads. Plain types only
// (no zod on the client); the server's schema is api/ai/planning/schema.ts.
import type { RepoCopy } from "./code";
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
  "repoGone",
  "repoChanged",
  "dataGone",
  "dataChanged",
  "noRepos",
  "repoNotReady",
  "repoAuth",
  "repoRef",
  "tooLong",
  "budget",
  "noProvider",
  "runnerOutdated",
  "chatGone",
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
  /** A chat turn: who asked in the chat (the requester is the code host, whose settings it ran with); null otherwise or once gone */
  askedBy: string | null;
  errorCode: string | null;
  attempts: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** How far a running run has got, while it runs (kept in the server's memory, never stored); null otherwise or before its first step */
  progress: AiRunProgress | null;
};

/** What a run under way did last: a file it read, one a search found, one it listed (never a refused call). */
export const PROGRESS_VIAS = ["read", "hit", "listed"] as const;
export type ProgressVia = (typeof PROGRESS_VIAS)[number];

/**
 * A run under way, as its viewers see it move: the runner fetching the code, or the agent at work
 * (steps: its turns on the runner, its tool calls on a desktop), with the last file it touched when
 * known (a desktop says it), relative to its folder. `at`: when the server heard it.
 */
export type AiRunProgress = { phase: "fetch" | "agent"; steps: number; last: { via: ProgressVia; path: string } | null; at: number };

/** A done run with its plan. */
export type AiAnalysisView = AiRunView & {
  result: PlanningResult;
  /** When it was published on the tracker, and by whom (null once their account is gone) */
  publishedAt: number | null;
  publishedBy: string | null;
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
  /** The repositories its runs read on the server (batch 6) */
  repositoryIds: number[];
  /** The databases its server runs read (batch 7) */
  dataSourceIds: number[];
  updatedAt: number;
};

/** A repository's state: added (deploy key not tried yet), fetched, failing, or its host's key changed (runs blocked). */
export const REPO_STATUSES = ["new", "ok", "failed", "hostKeyChanged"] as const;
export type AiRepoStatus = (typeof REPO_STATUSES)[number];

/**
 * Why a pasted deploy key, an address or an access is refused. "linkSecret": the address holds a user or a
 * token; "linkBranch": it can be more than one branch's; "access": the address and what reaches it don't
 * go together; "secret": its host or port changed, so the token or the password is asked again;
 * "certificate": not certificates; "sharedKey": other repositories use the key, here or everywhere?;
 * "sameKey": the repository to take the key from has none to give.
 */
export type AiRepoProblem = "address" | "host" | "format" | "encrypted" | "type" | "count" | "linkSecret" | "linkBranch" | "access" | "secret" | "certificate" | "sharedKey" | "sameKey";

/** A repository as Settings › AI lists it: never its private key. */
export type AiRepositoryView = {
  id: number;
  name: string;
  url: string;
  host: string;
  port: number;
  branch: string | null;
  /** What to add to the git host as a read-only deploy key */
  publicKey: string;
  keyFingerprint: string;
  hostKeyFingerprint: string | null;
  hostKeyConfirmedAt: number | null;
  status: AiRepoStatus;
  lastCommit: string | null;
  lastFetchAt: number | null;
  errorCode: string | null;
  /** The scopes that read it */
  scopeIds: number[];
  /** The copy people's agents read, and who they are: roles of the whole server, teams */
  copy: RepoCopy;
  readers: { roleIds: number[]; teamIds: number[] };
  updatedAt: number;
};

/** A project the admin may scope: from the server's catalogues (no tracker read). */
export type AiScopeCandidate = { trackerType: string; trackerBase: string; projectKey: string; projectName: string };
