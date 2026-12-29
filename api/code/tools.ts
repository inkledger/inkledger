// The code tools as they are asked (docs/work/reference-code.md): what an agent (over MCP) or the Desk's
// chat may ask of a repository's copy on the server, checked by the server and again by the runner.
// Read only, and closed: fixed operations with fixed options, never a command line. They work like
// the ones a coding agent has on a checkout of its own (context lines, filters, pages, several files
// at once), plus the repository's history. Pure: both the server and the runner load it.
import { z } from "zod";

export const REPO_TOOLS = ["ls", "find", "grep", "read", "log", "show", "blame", "diff"] as const;
export type RepoTool = (typeof REPO_TOOLS)[number];

/** Everything one answer says (chars): inside what a client takes from a tool, cut with how to go on. */
export const ANSWER_CHARS = 60_000;
export const READ_LINES_MAX = 2_000;
export const READ_FILES_MAX = 10;
export const BLAME_LINES_MAX = 500;
export const LOG_MAX = 200;
export const HITS_MAX = 1_000;

// Models send numbers and booleans as strings now and then: read them leniently.
const int = (min: number, max: number) => z.preprocess((v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v), z.number().int().min(min).max(max));
const flag = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean());
/** Text given to git or ripgrep as a value: one line, no control characters. */
const words = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127), "one line, no control characters");
const path = z.string().max(1_000);
const page = { limit: int(1, HITS_MAX).optional(), offset: int(0, 1_000_000).default(0) };
/** A commit by its hash (never a name an option could hide in), or a number of steps before one. */
export const revision = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{7,64}(?:\^|~\d{1,4})?$/i, "a commit hash of 7 characters or more, optionally with ^ or ~n");
const day = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a day as YYYY-MM-DD");

export const repoToolSchemas = {
  ls: z.strictObject({ path: path.default(""), depth: int(1, 4).default(1) }),
  find: z.strictObject({ pattern: words(300), path: path.default(""), ...page }),
  grep: z.strictObject({
    pattern: words(500),
    /** The pattern as it is written, not a regular expression */
    literal: flag.default(false),
    ignoreCase: flag.default(false),
    path: path.default(""),
    glob: words(300).optional(),
    /** ripgrep's file types: ts, java, sql… */
    type: z
      .string()
      .regex(/^[a-z0-9_-]{1,30}$/)
      .optional(),
    context: int(0, 20).default(0),
    mode: z.enum(["content", "files", "count"]).default("content"),
    ...page,
  }),
  read: z.strictObject({
    files: z
      .array(z.strictObject({ path: path.min(1), from: int(1, 10_000_000).optional(), to: int(1, 10_000_000).optional() }))
      .min(1)
      .max(READ_FILES_MAX),
  }),
  log: z.strictObject({
    path: path.optional(),
    /** Part of the author's name */
    author: words(200).optional(),
    since: day.optional(),
    until: day.optional(),
    /** Words in the commit message */
    message: words(300).optional(),
    /** Commits that added or removed this very text */
    text: words(500).optional(),
    /** The files each commit touched, too */
    files: flag.default(false),
    limit: int(1, LOG_MAX).default(30),
    offset: int(0, 1_000_000).default(0),
  }),
  show: z.strictObject({ revision, path: path.optional(), patch: flag.default(true) }),
  blame: z.strictObject({ path: path.min(1), from: int(1, 10_000_000).optional(), to: int(1, 10_000_000).optional() }),
  diff: z.strictObject({ base: revision, head: revision.optional(), path: path.optional(), patch: flag.default(true) }),
} satisfies Record<RepoTool, z.ZodType>;

export type RepoToolArgs = { [K in RepoTool]: z.output<(typeof repoToolSchemas)[K]> };
/** One call, its arguments read. */
export type RepoToolCall = { [K in RepoTool]: { tool: K; args: RepoToolArgs[K] } }[RepoTool];

/** A call's arguments checked, or why they can't be run (said back to whoever asked). */
export function parseToolCall(tool: RepoTool, args: unknown): { ok: true; call: RepoToolCall } | { ok: false; error: string } {
  const parsed = repoToolSchemas[tool].safeParse(args ?? {});
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ") };
  return { ok: true, call: { tool, args: parsed.data } as RepoToolCall };
}

/** Why a copy can't be read: no copy yet, or the commit asked is no longer kept. */
export const READ_REFUSALS = ["preparing", "commitGone"] as const;
export type ReadRefusal = (typeof READ_REFUSALS)[number];

/** The version an answer was read from. */
export type ReadVersion = { branch: string; commit: string; /** ISO */ committedAt: string };

/** What a call answers. `error`: the call itself was wrong (a path that isn't there, a bad pattern): said to the model. */
export type ToolAnswer = { ok: true; version: ReadVersion; text: string; error: boolean } | { ok: false; code: ReadRefusal; current: ReadVersion | null };

/** Not ready yet: its ticket collects it later. */
export type PendingAnswer = { ok: false; code: "pending"; ticket: string };
export const ticketSchema = z.string().regex(/^[\w-]{32}$/);

/** Text cut to what an answer holds, saying so and how to go on. */
export function capAnswer(text: string, how: string, max = ANSWER_CHARS): string {
  if (text.length <= max) return text;
  const note = `\n\n(cut here, ${text.length - max} more characters: ${how})`;
  const kept = text.slice(0, max - note.length);
  const line = kept.lastIndexOf("\n");
  return (line > max / 2 ? kept.slice(0, line) : kept) + note;
}
