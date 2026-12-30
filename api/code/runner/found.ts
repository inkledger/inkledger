// What a tool finds in one repository (docs/work/reference-code.md), before it is an answer: its paths are
// from the repository's root and say nothing of who asked, so readers may share it. compose.ts puts the
// repositories together, in one order, cut to the page asked, with /inkledger/<folder>/ back in front.
import type { Remote } from "../tools";

/** A path as the reader names it. */
export type At = (rel: string) => string;
/** Words with paths in them. */
export type Said = (at: At) => string;

/** The call was wrong or finds nothing it can read: said to whoever asked, as the tool's answer. */
export class ToolError extends Error {
  readonly said: Said;
  constructor(said: string | Said) {
    const words = typeof said === "string" ? () => said : said;
    super(words((rel) => rel || "/"));
    this.said = words;
  }
}

/** A folder that is another repository's, at a commit of it. */
export type Submodule = { path: string; commit: string; remote: Remote | null };
/** What a repository has at a commit that its copy here doesn't. */
export type Missing = {
  submodules: Submodule[];
  links: { path: string; to: string }[];
  /** Files left out by the rules */
  denied: number;
  /** Files whose content is kept elsewhere (Git LFS) */
  pointers: string[];
};
export const NOTHING_MISSING: Missing = { submodules: [], links: [], denied: 0, pointers: [] };

export type FoundLine = { n: number; match: boolean; text: string; /** What matched in it, when only that is asked */ only?: string[] };
export type FoundFile = { path: string; /** Matching lines */ matches: number; lines: FoundLine[]; /** Not text: its lines aren't shown */ binary: boolean };
export type Commit = {
  hash: string;
  /** Epoch seconds: the order between repositories */
  at: number;
  head: string;
  /** What it changed, as git shows it */
  body: string;
};
export type Author = { name: string; commits: number; subjects: string[] };

export type Found = {
  /** What wasn't gone through, where this looked */
  missing: Missing;
  notes: Said[];
  /** What it adds up to: said before a long answer too */
  totals?: Said[];
} & (
  | { kind: "files"; files: FoundFile[]; /** Files and matching lines there are, those not brought here included */ total: { files: number; lines: number }; /** Every file there is, when only a page of them is in `files` */ paths?: string[]; /** Asked with an accent or a byte: how many of all these aren't in UTF-8 in the repository; null: not known */ notUtf8?: { windows: number; other: number } | null }
  | { kind: "read"; files: { text: Said; submodule: Submodule | null; error: boolean }[] }
  | { kind: "commits"; commits: Commit[]; page: { skip: number; limit: number | null }; /** From the first one on: how many were asked for, and how many there are */ oldest?: { asked: number; of: number }; /** There are more than these */ more: boolean; reverse: boolean; /** One line each */ short: boolean }
  | { kind: "authors"; authors: Author[]; page: { numbered: boolean; summary: boolean; /** Not by author */ grouped: boolean } }
  | { kind: "count"; commits: number }
  | { kind: "text"; text: Said }
);
