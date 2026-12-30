// The server's copies of the repositories and who reads them (docs/work/reference-code.md): what the
// settings and the agent API answer. Plain types only (no zod on the client).

import type { AiRepositoryView } from "./aiPlanning";

/** The runner that keeps the copies: ready, none set up, not answering, or older than they are. */
export type CopiesRunner = "ok" | "off" | "down" | "outdated";

/** Why a repository's copy isn't brought up to date: the runner's reasons, and the ones it can't be reached for. */
export const COPY_ERRORS = ["hostKey", "repoAuth", "repoUnreachable", "repoRef", "full", "lowDisk", "tooBig", "otherHistory", "failed", "hostKeyMissing", "keyUnreadable", "host", "unresolved"] as const;
export type CopyErrorCode = (typeof COPY_ERRORS)[number];
export const isCopyError = (code: string | null): code is CopyErrorCode => (COPY_ERRORS as readonly (string | null)[]).includes(code);

/** A repository's copy as Settings › Repository shows it. */
export type RepoCopy = {
  /** The commit ready to read, its date and its branch (null: none yet) */
  commit: string | null;
  committedAt: number | null;
  branch: string | null;
  checkedAt: number | null;
  error: CopyErrorCode | null;
};

/** How a repository stands, in one word for whoever looks after it, from the copy there really is. */
export const REPO_STATES = [
  "unassigned", // open to nobody: no copy is kept
  "confirm", // an administrator has something to say first: who reads it at this address, what is left out, or whether it is still the same project
  "waitingRunner", // no runner, or it doesn't answer, or is older than this
  "preparing", // no copy with today's settings yet
  "behind", // readable, but the last look failed
  "failed", // no copy, and the last look failed
  "ready",
] as const;
export type RepoState = (typeof REPO_STATES)[number];

/** Who a repository was open to when a window was opened, and what it was: saving asks that it still is. */
export type AccessSeen = { url: string; sourceVersion: number; roleIds: number[]; teamIds: number[] };

/** A repository as an administrator sees it, with what reading its copy adds. */
export type RepositoryView = AiRepositoryView & {
  state: RepoState;
  sourceVersion: number;
  /** Its own globs never read; null: none settled yet (the first readers take the linked projects'), or unreadable: nobody reads it */
  denyGlobs: string[] | null;
  /** Left out of every repository, besides its own */
  denyDefaults: string[];
};

/** The roles of the whole server and the teams a repository may be opened to. */
export type RepoReaders = { roles: { id: number; name: string; system: string | null }[]; teams: { id: number; name: string }[] };

/** How the copies stand on the server as a whole. */
export type CopiesStatus = { runner: CopiesRunner; usedBytes: number | null; maxBytes: number | null; full: boolean; /** Repositories whose branch now has another history, and the commit it leads to: is it still the same project? */ otherHistory: { id: number; commit: string }[] };

/** A repository a person's agents may read. */
export type CodeSource = {
  id: number;
  /** Its identity: the name and the folder are labels */
  key: string;
  name: string;
  /** Under CODE_ROOT */
  folder: string;
  branch: string | null;
  commit: string | null;
  /** ISO time of that commit */
  committedAt: string | null;
  /** ISO time its branch was last looked at */
  checkedAt: string | null;
  /** The last look failed: the copy may be behind its branch */
  behind: boolean;
  /** The projects it belongs to, by key */
  projects: string[];
  /** Where a clone of it comes from: how the app tells one on the reader's computer */
  remotes: { host: string; path: string }[];
  /** The globs never read of it: files there are, that no answer shows */
  excludes: string[];
};
/** What a person's agents read: `on` as they chose it, the repositories open to them, and the runner. */
export type CodeSources = {
  on: boolean;
  runner: CopiesRunner;
  /** Why nothing can be read now, and the same said to the reader; null: it can */
  reason: Extract<CodeRefusal, "none" | "off" | "signInAgain" | "runnerOff" | "runnerDown" | "runnerOutdated"> | null;
  message: string | null;
  /** Until when their last company sign-in lets them read (ISO); null: nothing to renew. `soon`: worth saying now */
  signIn: { until: string; soon: boolean } | null;
  repositories: CodeSource[];
};

/**
 * A repository's page on its git host, as copied from the browser (GitHub, GitLab, Bitbucket, Gitea,
 * a folder or a branch of it open or not), read as the SSH address it is cloned from and the branch it
 * shows. Null for anything that isn't such a link. The host may listen for SSH elsewhere: shown to be
 * checked, never taken silently.
 */
export function repoFromLink(raw: string): { url: string; branch: string | null } | null {
  let link: URL;
  try {
    link = new URL(raw.trim());
  } catch {
    return null;
  }
  if (link.protocol !== "https:" && link.protocol !== "http:") return null;
  const host = link.hostname.toLowerCase();
  const parts = link.pathname.split("/").filter(Boolean).map(p => decodeURIComponent(p));
  // GitLab: any depth of groups, its own pages after "-"; the others: owner and name, then the page.
  const dash = parts.indexOf("-");
  const at = dash >= 0 ? dash : host === "gitlab.com" ? parts.length : Math.min(parts.length, 2);
  const project = parts.slice(0, at);
  if (project.length < 2) return null;
  const page = parts.slice(dash >= 0 ? dash + 1 : at);
  // "tree/<branch>", "blob/<branch>/<file>", "src/branch/<branch>": a branch with slashes can't be told from a folder, its first part is taken.
  const branch = page[0] === "src" && page[1] === "branch" ? page[2] : page[0] === "tree" || page[0] === "blob" || page[0] === "src" ? page[1] : undefined;
  return { url: `git@${host}:${project.join("/").replace(/\.git$/, "")}.git`, branch: branch ?? null };
}

// --- reading, as the desktop app, the server and the runner say it (docs/work/reference-code.md)
// One invariant: no answer holds a content all of whose paths are left out by the rules in force when it
// leaves, whatever revision, ticket or copy it comes from. So who may read and by which rules is asked
// again each time a piece of an answer is about to be sent, not only when it was asked for.

/** Where every repository is, for whoever reads: /inkledger/<folder>/… */
export const CODE_ROOT = "/inkledger/";

/** Why nothing was read. The same for a repository that isn't there and one not open to the reader. */
export const CODE_REFUSALS = [
  "unknown", // no such repository, or not open to the reader
  "none", // no repository is open to the reader
  "off", // they turned it off
  "signInAgain", // their company sign-in is too old (SSO)
  "preparing", // no copy ready yet, or one with today's rules
  "commitGone", // the version of this conversation is no longer kept
  "moved", // the folder's name is now another repository's
  "sourceChanged", // the address now leads to another project
  "busy", // too many readings waiting
  "cancelled",
  "ticketGone", // too old, or not the reader's
  "timedOut",
  "tooBig",
  "runnerOff",
  "runnerDown",
  "runnerOutdated",
  "auditUnavailable", // the reading can't be written down, so it isn't given
  "badCall",
] as const;
export type CodeRefusal = (typeof CODE_REFUSALS)[number];

/** Why a search over every repository left one out: always said, even when nothing was found. */
export const CODE_SKIPS = ["local", "preparing", "failed", "commitGone"] as const;
export type CodeSkip = (typeof CODE_SKIPS)[number];

/** A repository as an answer was read from it. `key`: its identity (the name and folder are labels). */
export type SourceRead = {
  key: string;
  folder: string;
  branch: string;
  /** The commit read, really */
  readCommit: string;
  committedAt: string;
  /** The last one ready: another when the conversation stays on an earlier one */
  latestCommit: string;
};

/** What the server answers the app. An answer in parts: each has the same `stamp`, or all of them are thrown away. */
export type CodeReply =
  | {
      status: "done";
      text: string;
      part: number;
      parts: number;
      /** For the next parts (null: this is all of it) */
      ticket: string | null;
      /** Versions and rules it was read with, in short */
      stamp: string;
      sources: SourceRead[];
      skipped: { folder: string; why: CodeSkip }[];
      /** Folders asked for by a name they had before */
      renamed: { from: string; to: string }[];
      /** The call was wrong (a path that isn't there): `text` says why */
      error: boolean;
    }
  | { status: "pending"; ticket: string; /** Readings before it (null: under way) */ ahead: number | null }
  /** The rules or who may read changed while it was read: ask the whole of it again, once */
  | { status: "changed" }
  /** `forget`: what the app must no longer hold on to (folders seen, versions kept by key) */
  | { status: "refused"; code: CodeRefusal; message: string; forget: { folders: string[]; keys: string[] } };
