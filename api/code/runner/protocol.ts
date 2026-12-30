// What the server and the AI runner say to each other (docs/work/reference-code.md). The runner
// (api/ai-runner.ts, its own container) holds no server secret: each request brings the deploy keys
// or tokens it needs, opened by the server for it only. Every request carries the runner's token
// (AI_RUNNER_TOKEN).
import { createHash } from "node:crypto";
import { z } from "zod";
import { CODE_CALLS, ticketSchema, type ReadVersion } from "../tools";
import { CODE_SKIPS } from "@contracts/code";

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

/** A repository over ssh: where it is, the host key pinned for it, the deploy key opened for this look. */
const sshRepoSchema = z.strictObject({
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

export const hostKeysRequestSchema = z.strictObject({ host: hostName, ip: hostName, port: z.number().int().min(1).max(65_535) });
export type HostKeysRequest = z.infer<typeof hostKeysRequestSchema>;
/** A key the host showed, with its fingerprint as ssh-keygen -l prints it. */
export type ScannedHostKey = { key: string; fingerprint: string };

/** A repository's address, for a look or a copy: over ssh, or https (file:// only on a runner built for tests). Never with a user or a token in an https one. */
const remoteUrl = z.union([sshRepoSchema.shape.url, z.string().max(600).regex(/^https:\/\/[^\s@?#]+$/)]);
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
const remoteShape = sshRepoSchema.extend({ url: remoteUrl, hostKey: hostKeyLine.optional(), privateKey: sshRepoSchema.shape.privateKey.optional(), https: httpsAccessSchema.optional() });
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
/** Why a repository can't be reached. */
export type RepoFailure =
  /** The host showed another key than the one pinned */
  | "hostKey"
  /** The host refused the deploy key or the token */
  | "repoAuth"
  /** The host could not be reached */
  | "repoUnreachable"
  /** The host's certificate is not one to trust (HTTPS) */
  | "certificate"
  /** The host answered with another address, never followed (HTTPS) */
  | "redirect"
  /** The branch is not there */
  | "repoRef";
export type RepoTestAnswer = { ok: true; commit: string } | { ok: false; code: RepoFailure };

/** A key line's fingerprint as ssh-keygen -l prints it ("SHA256:…", no padding). */
export const hostKeyFingerprint = (line: string): string =>
  `SHA256:${createHash("sha256")
    .update(Buffer.from(line.split(" ")[1] ?? "", "base64"))
    .digest("base64")
    .replace(/=+$/, "")}`;

/** `readings`: those under way and those in line now; absent, the runner takes none or is older. */
export type RunnerHealth = { ok: true; protocol: number; readings?: { running: number; waiting: number } };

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
  /** Where it comes from: what the address of a submodule is relative to */
  remote: z.strictObject({ host: z.string().max(253), path: z.string().max(600) }).nullable().optional(),
});
export type ReadSource = z.infer<typeof readSourceSchema>;
/** A repository open to the reader and where it comes from: a submodule is told by it. Said to this reader only. */
const linkedSchema = z.strictObject({ folder: readSourceSchema.shape.folder, host: z.string().max(253), path: z.string().max(600) });
export type Linked = z.infer<typeof linkedSchema>;
export const readRequestSchema = z.strictObject({ reader, sources: z.array(readSourceSchema).min(1).max(500), linked: z.array(linkedSchema).max(5_000).optional(), /** None was named: one that can't be read is left out, and said */ every: z.boolean(), /** Left out because the reader has them on their computer: said in the answer, whoever collects it */ local: z.array(sourceKey).max(5_000).optional(), tool: z.enum(CODE_CALLS), args: z.record(z.string(), z.unknown()) });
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
    /** The names (ReadSource.aliases) it was asked by that aren't its folder any more */
    renamed: z.array(z.object({ key: sourceKey, from: z.string() })).optional(),
    error: z.boolean(),
  }),
  z.object({ status: z.literal("pending"), ticket: ticketSchema, ahead: z.number().int().nullable() }),
  z.object({ status: z.literal("changed") }),
  z.object({ status: z.literal("refused"), code: z.enum(RUNNER_READ_REFUSALS), key: sourceKey.nullable(), /** Said to the model (badCall), or how big it was (tooBig) */ detail: z.string().max(4_000).nullable() }),
]);
export type ReadAnswer = z.infer<typeof readAnswerSchema>;
/** The first protocol with these: the server sends them only to a runner that says it. */
export const RUNNER_PROTOCOL_READING = 4;

/** 3: the copies people read. 4: read by identity and in parts. A server sends each only to a runner that says it (1 and 2 ran analyses). */
export const RUNNER_PROTOCOL = 4;
/** By identity (sourceVersion) since 4: an older runner refuses what it doesn't know. */
export const RUNNER_PROTOCOL_COPIES = 4;
