// What the server and the AI runner say to each other (docs/work/ai-layer.md §4, batch 6). The runner
// (api/ai-runner.ts, its own container) holds no server secret: each job brings the one API key and the
// deploy keys it needs, opened by the server for this run only. Every request carries the runner's
// token (AI_RUNNER_TOKEN); a job's answer streams back as JSON lines (progress, then one outcome), so
// a run of minutes never waits on a silent connection.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { LocalObserved } from "@contracts/aiLocal";

/** A host name or an IP address (an IPv6 one without brackets): what ssh is told, never an option. */
const hostName = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/);

/** A pinned host key as known_hosts holds it after the host: "ssh-ed25519 AAAA…". */
export const hostKeyLine = z
  .string()
  .max(4_000)
  .regex(/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/);

/** A folder name inside a run: what the model sees each repository as. */
export const repoLabel = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);

/** One repository to read: where it is, the host key pinned for it, the deploy key opened for this job. */
export const runnerRepoSchema = z.strictObject({
  label: repoLabel,
  /** ssh://user@host:port/path (file:// only on a runner built for tests) */
  url: z
    .string()
    .max(600)
    .regex(/^(ssh|file):\/\/[^\s]+$/),
  /** The host as the address names it: the name the host key is pinned under */
  host: hostName,
  /** The address the server checked and pinned (never resolved again by the runner) */
  ip: hostName,
  port: z.number().int().min(1).max(65_535),
  hostKey: hostKeyLine,
  privateKey: z.string().min(1).max(10_000),
  /** null: the remote's default branch */
  branch: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9._/-]+$/)
    .nullable(),
});
export type RunnerRepo = z.infer<typeof runnerRepoSchema>;

/** The run's database tools (batch 7): what the model calls them, through the in-process MCP server "ikl-db". */
export const DATA_SERVER = "ikl-db";
export const DATA_TOOLS = ["schema", "query"] as const;
export type DataTool = (typeof DATA_TOOLS)[number];
export const dataToolName = (t: DataTool) => `mcp__${DATA_SERVER}__${t}`;

/** A database as a run names it (the source's name in Settings), and whether its rows may be read or its schema only. */
const dataSourceName = z.string().min(1).max(80);
export const runnerDataSchema = z.strictObject({
  /** Where the runner asks the server (POST, the token as a bearer): the server alone holds the databases' passwords */
  url: z
    .string()
    .max(500)
    .regex(/^https?:\/\/[^\s]+$/),
  /** This run's token: valid only while the run is under way on the server */
  token: z.string().min(32).max(200),
  sources: z
    .array(z.strictObject({ name: dataSourceName, rows: z.boolean() }))
    .min(1)
    .max(20),
});
export type RunnerData = z.infer<typeof runnerDataSchema>;

/** One call of a run's database tool, as the runner sends it to the server. */
export const dataCallSchema = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("schema"), source: dataSourceName, table: z.string().max(200).nullish(), filter: z.string().max(100).nullish() }),
  z.strictObject({ tool: z.literal("query"), source: dataSourceName, sql: z.string().min(1).max(20_000) }),
]);
export type DataCall = z.infer<typeof dataCallSchema>;
/** The server's answer: what the model reads (a schema, rows, or why not), and whether it is an error. */
export const dataAnswerSchema = z.strictObject({ ok: z.boolean(), text: z.string().max(100_000) });
export type DataAnswer = z.infer<typeof dataAnswerSchema>;

export const runnerJobSchema = z.strictObject({
  runId: z.number().int().positive(),
  apiKey: z.string().min(1).max(500),
  model: z.string().min(1).max(100),
  /** The playbook and the run's rules, appended to the agent's system prompt */
  system: z.string().max(200_000),
  /** The request: the repositories by label, then the issue fenced as data */
  prompt: z.string().max(400_000),
  /** The plan's JSON schema */
  schema: z.record(z.string(), z.unknown()),
  /** Globs never read, relative to each repository (the server's defaults and the scope's) */
  deny: z.array(z.string().max(200)).max(500),
  repos: z.array(runnerRepoSchema).min(1).max(20),
  /** The databases the run may consult, through the server (absent: none) */
  data: runnerDataSchema.optional(),
  maxTurns: z.number().int().min(1).max(200),
  maxBudgetUsd: z.number().positive().max(100),
  /** The whole job, fetch included */
  timeoutMs: z
    .number()
    .int()
    .min(10_000)
    .max(13 * 60_000),
});
export type RunnerJob = z.infer<typeof runnerJobSchema>;

/** Why a job ended without a plan. */
export const RUNNER_FAILURES = [
  /** The host showed another key than the one pinned */
  "hostKey",
  /** The host refused the deploy key */
  "repoAuth",
  /** The host could not be reached */
  "repoUnreachable",
  /** The branch is not there */
  "repoRef",
  /** Anthropic refused the API key */
  "credential",
  "rateLimited",
  /** Anthropic could not be reached, or failed */
  "unreachable",
  /** No plan matching the schema */
  "badOutput",
  /** Out of turns or of the run's budget */
  "tooLong",
  "timeout",
  "cancelled",
  /** Claude Code failed in another way */
  "agent",
  /** The runner is at its limit of jobs */
  "busy",
] as const;
export type RunnerFailure = (typeof RUNNER_FAILURES)[number];

export type RunnerUsage = { inputUnits: number; outputUnits: number };

/** One line of a job's answer. */
export type RunnerEvent =
  | { type: "progress"; phase: "fetch" | "agent"; turns: number }
  | {
      type: "done";
      result: unknown;
      usage: RunnerUsage;
      costUsd: number;
      turns: number;
      /** Every file tool call, as the runner saw it in Claude Code's stream (root = a repository's label) */
      observed: LocalObserved[];
      repos: { label: string; commit: string }[];
      /** Calls of the database tools (each answered by the server, which counts them too) */
      dataCalls: number;
    }
  | { type: "failed"; code: RunnerFailure; repo: string | null; usage: RunnerUsage | null };

export const hostKeysRequestSchema = z.strictObject({ host: hostName, ip: hostName, port: z.number().int().min(1).max(65_535) });
export type HostKeysRequest = z.infer<typeof hostKeysRequestSchema>;
/** A key the host showed, with its fingerprint as ssh-keygen -l prints it. */
export type ScannedHostKey = { key: string; fingerprint: string };

export const repoTestSchema = runnerRepoSchema.omit({ label: true });
export type RepoTest = z.infer<typeof repoTestSchema>;
export type RepoTestAnswer = { ok: true; commit: string } | { ok: false; code: Extract<RunnerFailure, "hostKey" | "repoAuth" | "repoUnreachable" | "repoRef"> };

/** A key line's fingerprint as ssh-keygen -l prints it ("SHA256:…", no padding). */
export const hostKeyFingerprint = (line: string): string =>
  `SHA256:${createHash("sha256")
    .update(Buffer.from(line.split(" ")[1] ?? "", "base64"))
    .digest("base64")
    .replace(/=+$/, "")}`;

export type RunnerHealth = { ok: true; protocol: number; running: number; capacity: number };
/** 2: jobs may carry `data` (the database tools); a server sends it only to a runner saying 2 or more. */
export const RUNNER_PROTOCOL = 2;
export const RUNNER_PROTOCOL_DATA = 2;
