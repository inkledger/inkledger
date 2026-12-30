// What the server and the AI runner say to each other (docs/work/ai-layer.md §4, batch 6). The runner
// (api/ai-runner.ts, its own container) holds no server secret: each job brings the one API key and the
// deploy keys it needs, opened by the server for this run only. Every request carries the runner's
// token (AI_RUNNER_TOKEN); a job's answer streams back as JSON lines (progress, then one outcome), so
// a run of minutes never waits on a silent connection.
import { createHash } from "node:crypto";
import { z } from "zod";
import { CODE_CALLS, READ_REFUSALS, REPO_TOOLS, ticketSchema, type ReadVersion } from "../tools";
import { CODE_SKIPS } from "@contracts/code";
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
  /** The host's certificate is not one to trust (HTTPS) */
  "certificate",
  /** The host answered with another address, never followed (HTTPS) */
  "redirect",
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

/** A repository's address, for a look or a copy: over ssh, or https (file:// only on a runner built for tests). Never with a user or a token in an https one. */
const remoteUrl = z.union([runnerRepoSchema.shape.url, z.string().max(600).regex(/^https:\/\/[^\s@?#]+$/)]);
/** What signs in over HTTPS, opened for this look: a token or a password, for the account it is of. */
export const httpsAccessSchema = z.strictObject({
  user: z.string().regex(/^[^\p{Cc}]{1,200}$/u),
  /** One line: git reads no more of it */
  secret: z.string().regex(/^[^\p{Cc}]{1,4000}$/u),
  /** The certificate authority that takes the place of the public ones, PEM; null: the public ones */
  ca: z.string().max(100_000).nullable(),
});
export type HttpsAccess = z.infer<typeof httpsAccessSchema>;
/** A repository reached one way: its deploy key and the pinned host key over ssh, or `https`. */
const remoteShape = runnerRepoSchema.omit({ label: true }).extend({ url: remoteUrl, hostKey: hostKeyLine.optional(), privateKey: runnerRepoSchema.shape.privateKey.optional(), https: httpsAccessSchema.optional() });
export type Remote = z.infer<typeof remoteShape>;
/** One way only, the address's own; and over https the address leads to the host and port that were checked. */
const oneWay = (r: Remote): boolean => {
  if (!r.url.startsWith("https:")) return r.https === undefined && r.hostKey !== undefined && r.privateKey !== undefined;
  if (r.https === undefined || r.hostKey !== undefined || r.privateKey !== undefined) return false;
  try {
    const u = new URL(r.url);
    return u.hostname.replace(/^\[|\]$/g, "") === r.host && Number(u.port || 443) === r.port;
  } catch {
    return false;
  }
};
export const repoTestSchema = remoteShape.refine(oneWay);
export type RepoTest = Remote;
export type RepoTestAnswer = { ok: true; commit: string } | { ok: false; code: Extract<RunnerFailure, "hostKey" | "repoAuth" | "repoUnreachable" | "certificate" | "redirect" | "repoRef"> };

/** A key line's fingerprint as ssh-keygen -l prints it ("SHA256:…", no padding). */
export const hostKeyFingerprint = (line: string): string =>
  `SHA256:${createHash("sha256")
    .update(Buffer.from(line.split(" ")[1] ?? "", "base64"))
    .digest("base64")
    .replace(/=+$/, "")}`;

export type RunnerHealth = { ok: true; protocol: number; running: number; capacity: number };
// --- the copies people read (docs/work/reference-code.md), protocol 3

/** What a repository's address leads to: grows when that becomes another project (tools.ts sourceKeyOf). Absent: 1, as the column. */
const sourceVersion = z.number().int().positive().optional();
/** A repository as the runner tells it from the others: its id, its version and its address (another one is another copy). */
const repoRef = z.strictObject({ id: z.number().int().positive(), url: remoteUrl, sourceVersion });
/** Globs never read: the defaults and those of every project the repository is linked to. */
const denySchema = z.array(z.string().max(200)).max(2_000);
const commitHash = z.string().regex(/^[0-9a-f]{40,64}$/);
const syncRepoShape = remoteShape.extend({
  id: z.number().int().positive(),
  sourceVersion,
  deny: denySchema,
  /** The settings this look is made with, in short (api/code/sync.ts) */
  print: z.string().min(1).max(100),
  /** The tip an administrator said is still this project's, though its history has nothing in common with the copy ready */
  acceptedCommit: commitHash.nullable().optional(),
});
export const syncRepoSchema = syncRepoShape.refine(oneWay);
export type SyncRepo = z.infer<typeof syncRepoShape>;
export const syncRequestSchema = z.strictObject({
  /** Every repository people may read: the copies of any other go */
  keep: z.array(repoRef.extend({ /** Its rules, for one that can't be reached now: the copy is made again by them from what is on the disk */ deny: denySchema.optional() })).max(1_000),
  /** The ones that can be reached now, each with its key for this look */
  repos: z.array(syncRepoSchema).max(1_000),
  /** Asked for by hand: looked at whatever the time since the last look */
  now: z.array(z.number().int().positive()).max(1_000),
});
export type SyncRequest = z.infer<typeof syncRequestSchema>;

const syncEnvelope = z.strictObject({ keep: z.array(z.unknown()).max(1_000), repos: z.array(z.unknown()).max(1_000), now: syncRequestSchema.shape.now });
/** What tells a kept repository, whatever is wrong with the rest: without it nobody could say whose copy goes. */
const keptAnyhow = z.object({ id: z.number().int().positive(), url: z.string().min(1).max(2_000), sourceVersion });
/**
 * A sync read one repository at a time: one that isn't valid is `refused` (its id; what is wrong, by
 * field, never a value) and stops no other. Kept all the same, without its rules if they are what is
 * wrong: a mistake never takes a copy away. Null: not a sync, or a kept one that can't be told.
 */
export function parseSync(body: unknown): { req: SyncRequest; refused: { id: number; fields: string }[] } | null {
  const envelope = syncEnvelope.safeParse(body);
  if (!envelope.success) return null;
  const refused = new Map<number, string>();
  const refuse = (id: number, e: z.ZodError) => refused.set(id, [...new Set(e.issues.map((i) => i.path.join(".") || "access"))].join(", "));
  const keep: SyncRequest["keep"] = [];
  for (const k of envelope.data.keep) {
    const whole = syncRequestSchema.shape.keep.element.safeParse(k);
    const told = whole.success ? whole : keptAnyhow.safeParse(k);
    if (!told.success) return null;
    if (!whole.success) refuse(told.data.id, whole.error);
    keep.push(told.data);
  }
  const repos: SyncRepo[] = [];
  for (const r of envelope.data.repos) {
    const whole = syncRepoSchema.safeParse(r);
    const id = keptAnyhow.shape.id.safeParse(typeof r === "object" && r !== null && "id" in r ? r.id : null);
    if (whole.success) repos.push(whole.data);
    else if (id.success) refuse(id.data, whole.error);
  }
  return { req: { keep, repos, now: envelope.data.now }, refused: [...refused].map(([id, fields]) => ({ id, fields })) };
}

/**
 * Why a look at a repository failed. "full": the copies take all the space they may, none for one that
 * isn't there yet; "lowDisk": the disk itself is nearly full; "tooBig": past what one repository may take;
 * "otherHistory": the branch has nothing in common with the copy ready (another project at that address?).
 */
export const SYNC_ERRORS = ["hostKey", "repoAuth", "repoUnreachable", "certificate", "redirect", "repoRef", "full", "lowDisk", "tooBig", "otherHistory", "failed"] as const;
export type SyncError = (typeof SYNC_ERRORS)[number];
/** How a repository's copy stands. */
export type CopyState = {
  id: number;
  /** Its identity (tools.ts sourceKeyOf) */
  folder: string;
  print: string;
  busy: boolean;
  ready: ReadVersion | null;
  /** epoch ms */
  checkedAt: number | null;
  error: SyncError | null;
  /** With "otherHistory": the tip that was there, for an administrator to accept */
  otherTip: string | null;
};
export type SyncAnswer = { repos: CopyState[]; usedBytes: number; maxBytes: number; full: boolean; /** Free on the disk (null: not known), and what is kept free: under it nothing new is made */ freeBytes: number | null; reserveBytes: number; /** Repositories whose part of the request wasn't valid: not looked at */ refused?: number[] };

/** One tool over a repository's copy (api/code/tools.ts checks the arguments, here and on the server). */
export const callRequestSchema = z.strictObject({
  repo: repoRef,
  /** The version to read, by its hash (or the start of it); null: the one ready */
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/i)
    .nullable(),
  deny: denySchema,
  /** Which part of a long answer */
  part: z.number().int().min(1).max(100_000),
  tool: z.enum(REPO_TOOLS),
  args: z.record(z.string(), z.unknown()),
});
export type CallRequest = z.infer<typeof callRequestSchema>;
/** An answer asked for again by its ticket, with the repository it reads. */
export const collectRequestSchema = z.strictObject({ repositoryId: z.number().int().positive(), ticket: ticketSchema });
export type CollectRequest = z.infer<typeof collectRequestSchema>;
export const toolAnswerSchema = z.union([
  z.object({ ok: z.literal(false), code: z.literal("pending"), ticket: ticketSchema }),
  z.object({ ok: z.literal(false), code: z.literal("ticketGone") }),
  z.object({ ok: z.literal(true), version: z.object({ branch: z.string(), commit: z.string(), committedAt: z.string() }), text: z.string(), part: z.number(), parts: z.number(), error: z.boolean() }),
  z.object({ ok: z.literal(false), code: z.enum(READ_REFUSALS), current: z.object({ branch: z.string(), commit: z.string(), committedAt: z.string() }).nullable() }),
]);

// --- reading over one or more repositories (docs/work/reference-code.md), protocol 4

/** Who reads, as the runner tells one from another: never who they are. */
const reader = z.string().regex(/^[\w-]{16,64}$/);
export const sourceKey = z.string().regex(/^\d{1,10}\.\d{1,10}\.[0-9a-f]{12}$/);
const rulesId = z.string().regex(/^[0-9a-f]{12}$/);
/** A repository a reading may touch, with the rules in force now. */
export const readSourceSchema = z.strictObject({
  key: sourceKey,
  folder: z.string().regex(/^[a-z0-9_][a-z0-9._-]{0,99}$/),
  /** Names it went by before, in this conversation's paths */
  aliases: z.array(z.string().max(200)).max(20),
  /** The version this conversation keeps; null: the last one ready */
  pinnedCommit: commitHash.nullable(),
  deny: denySchema,
  rulesId,
});
export type ReadSource = z.infer<typeof readSourceSchema>;
export const readRequestSchema = z.strictObject({ reader, sources: z.array(readSourceSchema).min(1).max(500), /** None was named: one that can't be read is left out, and said */ every: z.boolean(), tool: z.enum(CODE_CALLS), args: z.record(z.string(), z.unknown()) });
export type ReadRequest = z.infer<typeof readRequestSchema>;
/** An answer, or its next part, by its ticket: with what is open to the reader now, and by which rules. */
export const moreRequestSchema = z.strictObject({ reader, ticket: ticketSchema, part: z.number().int().min(1).max(1_000_000), open: z.array(z.strictObject({ key: sourceKey, rulesId })).max(5_000) });
export type MoreRequest = z.infer<typeof moreRequestSchema>;
export const leaveRequestSchema = z.strictObject({ reader, ticket: ticketSchema });
export type LeaveRequest = z.infer<typeof leaveRequestSchema>;

const sourceReadSchema = z.object({ key: sourceKey, branch: z.string(), readCommit: commitHash, committedAt: z.string(), latestCommit: commitHash, rulesId });
export type RunnerSourceRead = z.infer<typeof sourceReadSchema>;
export const RUNNER_READ_REFUSALS = ["preparing", "commitGone", "busy", "cancelled", "ticketGone", "timedOut", "tooBig", "badCall"] as const;
export type RunnerReadRefusal = (typeof RUNNER_READ_REFUSALS)[number];
export const readAnswerSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    text: z.string(),
    part: z.number().int(),
    parts: z.number().int(),
    ticket: ticketSchema.nullable(),
    stamp: z.string(),
    sources: z.array(sourceReadSchema),
    skipped: z.array(z.object({ key: sourceKey, why: z.enum(CODE_SKIPS) })),
    error: z.boolean(),
  }),
  z.object({ status: z.literal("pending"), ticket: ticketSchema, ahead: z.number().int().nullable() }),
  z.object({ status: z.literal("changed") }),
  z.object({ status: z.literal("refused"), code: z.enum(RUNNER_READ_REFUSALS), key: sourceKey.nullable(), /** Said to the model (badCall), or how big it was (tooBig) */ detail: z.string().max(4_000).nullable() }),
]);
export type ReadAnswer = z.infer<typeof readAnswerSchema>;
/** The first protocol with these: the server sends them only to a runner that says it. */
export const RUNNER_PROTOCOL_READING = 4;

/** 2: jobs may carry `data` (the database tools). 3: the copies people read. 4: read by identity and in parts. A server sends each only to a runner that says it. */
export const RUNNER_PROTOCOL = 4;
/** By identity (sourceVersion) since 4: an older runner refuses what it doesn't know. */
export const RUNNER_PROTOCOL_COPIES = 4;
export const RUNNER_PROTOCOL_DATA = 2;
