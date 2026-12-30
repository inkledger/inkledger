// The code tools as they are asked (docs/work/reference-code.md): what an agent (over MCP) or the Desk's
// chat may ask of a repository's copy on the server, checked by the server and again by the runner.
// Read only, and closed: a git command is read option by option (runner/gitArgs.ts), never run as it is
// written. They work like the ones a coding agent has on a checkout of its own (context lines, filters,
// pages, several files at once), plus the repository's history. Pure: both the server and the runner load it.
import { createHash } from "node:crypto";
import { z } from "zod";
import { CODE_ROOT } from "@contracts/code";
import { globMatch } from "@contracts/codeTools";
import { lineOf, pathsChanged, wordsOf } from "./gitWords";

/**
 * How much of an answer comes at once (chars). Nothing is ever left out: a longer answer comes in parts,
 * each saying which it is and how many there are (partOf). The app joins them, and gives a long answer by its
 * beginning unless asked for the whole (src-tauri/src/code_reading.rs).
 */
export const PART_CHARS = 100_000;
export const READ_FILES_MAX = 10;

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
/** The version an answer was read from. */
export type ReadVersion = { branch: string; commit: string; /** ISO */ committedAt: string };

/** What collects an answer that wasn't ready. */
export const ticketSchema = z.string().regex(/^[\w-]{32}$/);

/** One part of a text, cut between lines (inside one only when it is longer than a part by itself), and how many parts there are. */
export function partOf(text: string, part: number, size = PART_CHARS): { text: string; part: number; parts: number } {
  const cuts = [0];
  while (text.length - cuts[cuts.length - 1] > size) {
    const from = cuts[cuts.length - 1];
    const line = text.lastIndexOf("\n", from + size - 1);
    // Never between the two halves of a character.
    const half = text.charCodeAt(from + size) >= 0xdc00 && text.charCodeAt(from + size) <= 0xdfff && size > 1 ? 1 : 0;
    cuts.push(line >= from ? line + 1 : from + size - half);
  }
  const at = Math.min(Math.max(part, 1), cuts.length);
  return { text: text.slice(cuts[at - 1], cuts[at] ?? text.length), part: at, parts: cuts.length };
}

// --- the tools: they work as the reader's own do on a checkout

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
      "-o": flag.default(false),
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

/** The paths of a git command written whole (/inkledger/<folder>/…, or after the ":" of a revision or a range of lines). */
const WHOLE = new RegExp(`(^|:)${CODE_ROOT}([^/]+)(/|$)`);
function foldersIn(command: string): string[] {
  const said = wordsOf(command);
  const found: string[] = [];
  if (said.ok) pathsChanged(said.words, (w) => (found.push(...(WHOLE.exec(w)?.slice(2, 3) ?? [])), w));
  return found.map((f) => CODE_ROOT + f);
}

/** The folders a call names; null: every repository. */
export function foldersAsked(call: CodeCall): string[] | null {
  const asked = call.tool === "read" ? call.args.files.map((f) => f.file_path) : call.tool === "git" ? (call.args.repo === undefined ? foldersIn(call.args.command) : [call.args.repo.startsWith(CODE_ROOT) ? call.args.repo : CODE_ROOT + call.args.repo]) : [call.args.path ?? ""];
  const folders = asked.map(folderOf);
  // A listing of the root names no repository; reading one asks for them all.
  return folders.length === 0 || folders.includes(null) ? null : [...new Set(folders.filter((f) => f !== null))];
}

/**
 * A call as one repository is asked it: its paths from the repository's root ("" for the root), and nothing
 * of the others, nor of which page is wanted of them all. So whoever asks the same of it shares its answer.
 */
export function callWithin(call: CodeCall, s: { folder: string; aliases: readonly string[] }): CodeCall {
  const mine = (path: string) => [s.folder, ...s.aliases].includes(folderOf(path) ?? "");
  const inside = (path: string | undefined) => (path !== undefined && mine(path) ? path.trim().slice(CODE_ROOT.length).split("/").slice(1).filter(Boolean).join("/") : "");
  switch (call.tool) {
    case "glob": {
      // The pattern may be written whole too.
      const [first, ...rest] = call.args.pattern.startsWith(CODE_ROOT) ? call.args.pattern.slice(CODE_ROOT.length).split("/") : [];
      const here = first !== undefined && rest.length > 0 && [s.folder, ...s.aliases].some((f) => globMatch(first, f));
      return { tool: "glob", args: { pattern: here ? `./${rest.join("/")}` : call.args.pattern, path: inside(call.args.path), offset: 0 } };
    }
    case "grep": {
      const { head_limit, offset, ...args } = call.args;
      const lines = args.output_mode === "content" && head_limit ? { head_limit: head_limit + offset } : {};
      const [, folder, rest] = new RegExp(`^${CODE_ROOT}([^/]+)/(.+)$`).exec(args.glob ?? "") ?? [];
      const glob = folder !== undefined && [s.folder, ...s.aliases].some((f) => globMatch(folder, f)) ? { glob: `/${rest}` } : {};
      return { tool: "grep", args: { ...args, ...glob, path: inside(args.path), ...lines, offset: 0 } };
    }
    case "read":
      return { tool: "read", args: { files: call.args.files.filter((f) => mine(f.file_path)).map((f) => ({ ...f, file_path: inside(f.file_path) })) } };
    case "git": {
      const said = wordsOf(call.args.command);
      if (!said.ok) return { tool: "git", args: { command: call.args.command } };
      const words = pathsChanged(said.words, (w) => {
        const [found, before, folder] = WHOLE.exec(w) ?? [];
        return found !== undefined && [s.folder, ...s.aliases].includes(folder) ? w.replace(found, before) || "." : w;
      });
      return { tool: "git", args: { command: lineOf(words) } };
    }
  }
}

/** Where a clone of it comes from: the host, and the path without its slash and ".git". Null: no address of a host's. */
export type Remote = { host: string; path: string };
export function remoteOf(url: string): Remote | null {
  try {
    const u = new URL(url);
    return { host: u.hostname.toLowerCase(), path: decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, "").replace(/\.git$/, "") };
  } catch {
    return null;
  }
}

/** Told apart by what is left out: bump it when the rules themselves change (git.ts deniedPath, contracts/codeTools.ts). */
const RULES = 2;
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
