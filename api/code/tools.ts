// The code tools as they are asked (docs/work/reference-code.md): what an agent (over MCP) or the Desk's
// chat may ask of a repository's copy on the server, checked by the server and again by the runner.
// Read only, and closed: fixed operations with fixed options, never a command line. They work like
// the ones a coding agent has on a checkout of its own (context lines, filters, pages, several files
// at once), plus the repository's history. Pure: both the server and the runner load it.
import { createHash } from "node:crypto";
import { z } from "zod";
import { CODE_ROOT } from "@contracts/code";

export const REPO_TOOLS = ["ls", "find", "grep", "read", "log", "show", "blame", "diff"] as const;
export type RepoTool = (typeof REPO_TOOLS)[number];

/**
 * How much of an answer comes at once (chars). Nothing is ever left out: a longer answer comes in parts,
 * each saying which it is and how many there are (partOf), so whoever reads gets all of it, as from a
 * checkout of their own. The app tells the client how long an answer may be (src-tauri/src/agent.rs).
 */
export const PART_CHARS = 100_000;
export const READ_FILES_MAX = 10;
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
export type ToolAnswer = { ok: true; version: ReadVersion; text: string; /** Which part of the answer this is, of how many */ part: number; parts: number; error: boolean } | { ok: false; code: ReadRefusal; current: ReadVersion | null };

/** Not ready yet: its ticket collects it later. */
export type PendingAnswer = { ok: false; code: "pending"; ticket: string };
export const ticketSchema = z.string().regex(/^[\w-]{32}$/);

/** One part of a text, cut between lines (inside one only when it is longer than a part by itself), and how many parts there are. */
export function partOf(text: string, part: number, size = PART_CHARS): { text: string; part: number; parts: number } {
  const cuts = [0];
  while (text.length - cuts[cuts.length - 1] > size) {
    const from = cuts[cuts.length - 1];
    const line = text.lastIndexOf("\n", from + size - 1);
    cuts.push(line > from ? line + 1 : from + size);
  }
  const at = Math.min(Math.max(part, 1), cuts.length);
  return { text: text.slice(cuts[at - 1], cuts[at] ?? text.length), part: at, parts: cuts.length };
}

// --- the five tools (they take the place of the ones above): they work as the reader's own do on a checkout

export const CODE_CALLS = ["glob", "grep", "read", "git"] as const;
export type CodeCallName = (typeof CODE_CALLS)[number];

/** Bump it when what a tool answers changes: nothing kept in memory is taken for the new one. */
export const ANSWER_FORMAT = 1;

// Names a model may know from other tools, read as ours.
const renamed = (names: Readonly<Record<string, string>>) => (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [Object.hasOwn(names, k) && !Object.hasOwn(v, names[k]) ? names[k] : k, x])) : v;
/** A path as a checkout's: /inkledger/<folder>/…, or the root itself. */
const codePath = z
  .string()
  .trim()
  .max(1_200)
  .refine((p) => p === "" || `${p.replace(/\/+$/, "")}/`.startsWith(CODE_ROOT), `a path starts with ${CODE_ROOT}<repository>/`);
const manyFrom = { head_limit: int(0, 1_000_000).optional(), offset: int(0, 10_000_000).default(0) };
const readFile = z.preprocess(renamed({ path: "file_path" }), z.strictObject({ file_path: codePath.min(1), offset: int(1, 10_000_000).optional(), limit: int(1, 10_000_000).optional() }));

export const codeCallSchemas = {
  glob: z.preprocess(renamed({ head_limit: "limit" }), z.strictObject({ pattern: words(300), path: codePath.optional(), limit: int(1, 1_000_000).optional(), offset: int(0, 10_000_000).default(0) })),
  grep: z.preprocess(
    renamed({ context: "-C", limit: "head_limit" }),
    z.strictObject({
      /** Lines too, with multiline */
      pattern: z.string().min(1).max(2_000).refine((p) => !p.includes("\0"), "no NUL"),
      path: codePath.optional(),
      glob: words(300).optional(),
      type: z
        .string()
        .regex(/^[a-z0-9_-]{1,30}$/)
        .optional(),
      output_mode: z.enum(["content", "files_with_matches", "count"]).default("files_with_matches"),
      "-i": flag.default(false),
      "-n": flag.default(true),
      "-A": int(0, 100_000).optional(),
      "-B": int(0, 100_000).optional(),
      "-C": int(0, 100_000).optional(),
      literal: flag.default(false),
      multiline: flag.default(false),
      ...manyFrom,
    }),
  ),
  read: z.preprocess(
    // One file, asked for as a reading tool of one file does.
    (v) => (v && typeof v === "object" && !Array.isArray(v) && !("files" in v) ? { files: [v] } : v),
    z.strictObject({ files: z.array(readFile).min(1).max(READ_FILES_MAX) }),
  ),
  git: z.strictObject({ command: words(4_000), repo: z.string().trim().min(1).max(200).optional() }),
} satisfies Record<CodeCallName, z.ZodType>;

export type CodeCallArgs = { [K in CodeCallName]: z.output<(typeof codeCallSchemas)[K]> };
export type CodeCall = { [K in CodeCallName]: { tool: K; args: CodeCallArgs[K] } }[CodeCallName];

/** A call's arguments checked, or why they can't be read. */
export function parseCodeCall(tool: CodeCallName, args: unknown): { ok: true; call: CodeCall } | { ok: false; error: string } {
  const parsed = codeCallSchemas[tool].safeParse(args ?? {});
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ") };
  return { ok: true, call: { tool, args: parsed.data } as CodeCall };
}

/** The folder a path is in, or null for the root of them all. */
export const folderOf = (path: string): string | null => path.trim().slice(CODE_ROOT.length).split("/")[0] || null;

/** The folders a call names; null: every repository. */
export function foldersAsked(call: CodeCall): string[] | null {
  const asked = call.tool === "read" ? call.args.files.map((f) => f.file_path) : call.tool === "git" ? (call.args.repo === undefined ? [] : [call.args.repo.startsWith(CODE_ROOT) ? call.args.repo : CODE_ROOT + call.args.repo]) : [call.args.path ?? ""];
  const folders = asked.map(folderOf);
  // A listing of the root names no repository; reading one asks for them all.
  return folders.length === 0 || folders.includes(null) ? null : [...new Set(folders.filter((f) => f !== null))];
}

/** Told apart by what is left out: bump it when the rules themselves change (git.ts deniedPath, contracts/codeTools.ts). */
const RULES = 1;
/** The rules in short: the same globs in any order give the same. */
export const rulesIdOf = (deny: readonly string[]): string => createHash("sha256").update(JSON.stringify([RULES, [...new Set(deny.map((g) => g.trim()))].sort()])).digest("hex").slice(0, 12);

/** A repository's identity: its row, and what its address leads to (`version` grows when that becomes another project). The name is a label. */
export const sourceKeyOf = (r: { id: number; url: string; sourceVersion: number }): string => `${r.id}.${r.sourceVersion}.${createHash("sha256").update(r.url).digest("hex").slice(0, 12)}`;

/** The folder a repository's name makes: what may be typed in a path without quotes. */
export const folderNameOf = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80) || "repository";

/** Each repository's folder: two names that make the same one (saved before that was refused) get their number after it. */
export function foldersFor(repos: readonly { id: number; name: string }[]): Map<number, string> {
  const taken = new Map<string, number>();
  for (const r of repos) taken.set(folderNameOf(r.name), (taken.get(folderNameOf(r.name)) ?? 0) + 1);
  return new Map(repos.map((r) => [r.id, (taken.get(folderNameOf(r.name)) ?? 0) > 1 ? `${folderNameOf(r.name)}-${r.id}` : folderNameOf(r.name)]));
}
