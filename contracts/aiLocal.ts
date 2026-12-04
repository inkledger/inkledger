// Issue planning on the user's own computer (docs/work/ai-layer.md §5, batch 4): the job the
// server hands the desktop app and what the app hands back. Plain types (no zod on the client):
// the server checks an outcome in api/ai/planning/local.ts, the app a job in
// src-tauri/src/ai_local.rs, and each side holds the other to these shapes.
import type { PlanningTriggerKind } from "./aiPlanning";

/** A run as the desktop takes it (aiPlanning.claim). The app builds the command itself; nothing here runs. */
export type LocalJob = {
  runId: number;
  /** The claim: an outcome or a renewal for an older one is refused. */
  generation: number;
  trigger: PlanningTriggerKind;
  issue: { key: string; title: string };
  /** The request (the issue, fenced as data), given to Claude Code on stdin. */
  prompt: string;
  /** The playbook with the run's rules, appended to Claude Code's system prompt. */
  playbook: string;
  playbookVersion: number;
  /** The plan's JSON schema, as text (Claude Code's --json-schema). */
  schema: string;
  /** The requester's folders for the issue's project and the projects read with it (Settings › Repository). */
  roots: { label: string; path: string }[];
  /** Globs never read, relative to each folder (the server's defaults and the scope's). */
  deny: string[];
  denyHash: string;
  maxTurns: number;
  /** When the claim ends unless renewed (epoch ms). */
  leaseUntil: number;
};

/** Why a desktop run ended without a plan. */
export const LOCAL_ERRORS = [
  "denyViolation",
  "unexpectedTool",
  "badOutput",
  "cliFailed",
  "noLogin",
  "timeout",
  "cancelled",
  "noProgram",
  "cliOutdated",
  "noConsent",
  "rootsUnavailable",
] as const;
export type LocalError = (typeof LOCAL_ERRORS)[number];

/** One tool call the run made, as the app saw it in Claude Code's own stream (never the model's word). */
export type LocalObserved = {
  tool: string;
  /** The folder's label; "" for the run's own folder. */
  root: string;
  /** Relative to the folder ("/"-separated). */
  path: string;
  ok: boolean;
  via: "read" | "hit" | "listed" | "asked";
};

/** A finished desktop run (aiPlanning.complete). */
export type LocalOutcome = {
  runId: number;
  generation: number;
  outcome: "done" | "failed";
  errorCode: string | null;
  result: unknown;
  observed: LocalObserved[];
  skipped: { label: string; reason: string }[];
  repos: { label: string; remote: string | null; branch: string | null; head: string | null; dirty: boolean | null }[];
  usage: { inputTokens: number; outputTokens: number } | null;
  cliVersion: string | null;
  finishedAt: number;
};

/** A claim holds this long; the app renews it while the run goes on, and never runs longer than 12 minutes. */
export const LOCAL_LEASE_MS = 15 * 60_000;
/** Turns a desktop run may take. */
export const LOCAL_MAX_TURNS = 60;

/**
 * A glob both the server and the desktop app read the same way: letters, digits and
 * `. _ - * ? / { } , @ + ~ #` and space, relative, never `..`, braces closed. The same rule as
 * `safe_glob` in src-tauri/src/ai_local/stream.rs (a glob the app can't read stops its run).
 */
export function isSafeDenyGlob(glob: string): boolean {
  const g = glob.trim();
  if (!g || g.length > 200 || g.startsWith("/") || g.split("/").includes("..")) return false;
  if (![...g].every((c) => /[\p{L}\p{N}]/u.test(c) || "._-*?/{},@+~# ".includes(c))) return false;
  return [...g].filter((c) => c === "{").length === [...g].filter((c) => c === "}").length;
}
