// The server's copies of the repositories and who reads them (docs/work/reference-code.md): what the
// settings and the agent API answer. Plain types only (no zod on the client).

import type { AiRepositoryView } from "./aiPlanning";

/** The runner that keeps the copies: ready, none set up, not answering, or older than they are. */
export type CopiesRunner = "ok" | "off" | "down" | "outdated";

/** Why a repository's copy isn't brought up to date: the runner's reasons, and the ones it can't be reached for. */
export const COPY_ERRORS = ["hostKey", "repoAuth", "repoUnreachable", "certificate", "redirect", "repoRef", "full", "lowDisk", "tooBig", "otherHistory", "failed", "hostKeyMissing", "keyUnreadable", "secretMoved", "host", "unresolved"] as const;
export type CopyErrorCode = (typeof COPY_ERRORS)[number];
export const isCopyError = (code: string | null): code is CopyErrorCode => (COPY_ERRORS as readonly (string | null)[]).includes(code);

/** A repository's copy as Settings › Repositories shows it. */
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

/** What a repository led to when a window was opened: what is decided there is about that. Not said (a page from before 0.3.7): never the one there is. */
export type SourceSeen = { url: string; sourceVersion: number; branch?: string | null };
/** The same, and who it was open to: saving asks that it still is. */
export type AccessSeen = SourceSeen & { roleIds: number[]; teamIds: number[] };

/** How a repository is reached: its deploy key over ssh, or a token or a password over https. */
export const ACCESS_KINDS = ["ssh", "token", "password"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];
/** One of the certificates trusted for a repository's host. */
export type RepoCertificate = { subject: string; /** epoch ms */ expiresAt: number };

/** A repository as an administrator sees it, with what reading its copy adds. */
export type RepositoryView = AiRepositoryView & {
  state: RepoState;
  /** Never its secret: it can only be replaced. Over https `publicKey` and `keyFingerprint` are empty; the same fingerprint on two is one key they share */
  accessKind: AccessKind;
  /** The account a token or a password is of; null over ssh */
  accessUser: string | null;
  /** The certificate authority of its host, in place of the public ones (empty: those) */
  certificates: RepoCertificate[];
  sourceVersion: number;
  /** All that an edit, a new access or a removal writes over or takes away, in short: sent back with it, so nothing is done to a repository that isn't the one shown any more */
  mark: string;
  /** Its own globs never read; null: none settled yet (the first readers take the linked projects'), or unreadable: nobody reads it */
  denyGlobs: string[] | null;
  /** Left out of every repository, besides its own */
  denyDefaults: string[];
};

/** The roles of the whole server and the teams a repository may be opened to, and how many people they stand for. */
export type RepoReaders = {
  /** `newAccounts`: a new single sign-on account gets it by itself */
  roles: { id: number; name: string; system: string | null; newAccounts: boolean }[];
  teams: { id: number; name: string; newAccounts: boolean }[];
  /** Every account that can sign in, once: how many hold exactly these. Never who they are */
  people: { roleIds: number[]; teamIds: number[]; count: number }[];
};

/** How the copies stand on the server as a whole. */
export type CopiesStatus = { runner: CopiesRunner; usedBytes: number | null; maxBytes: number | null; full: boolean; /** Readings under way and in line now; null: not known */ readings: { running: number; waiting: number } | null; /** Repositories whose branch now has another history, and the commit it leads to: is it still the same project? */ otherHistory: { id: number; commit: string }[] };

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
  /** The globs never read of it, its own and the ones of every repository: files there may be, that no answer shows */
  excludes: string[];
};
/** What a person's agents read: `on` as they chose it, the repositories open to them, and the runner. */
export type CodeSources = {
  on: boolean;
  runner: CopiesRunner;
  /** Why nothing can be read now, and the same said to the reader; null: it can */
  reason: Extract<CodeRefusal, "none" | "off" | "signInAgain" | "provisioningOff" | "runnerOff" | "runnerDown" | "runnerOutdated"> | null;
  message: string | null;
  /** Until when their last company sign-in lets them read (ISO); null: nothing to renew. `soon`: worth saying now */
  signIn: { until: string; soon: boolean } | null;
  repositories: CodeSource[];
};

/** Whether an address or a link carries a user or a token: refused as it is, and never said back. An ssh address names its user, which is no secret. */
export function linkCredential(raw: string): boolean {
  const s = raw.trim();
  if (/^ssh:/i.test(s)) return /^ssh:\/\/[^/@]*:[^/]*@/i.test(s);
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(s) || /[?&#;][^=&]*(token|secret|password|passwd|api_?key|private_?key)[^=&]*=/i.test(s);
}

/** What a link copied from the browser says of its repository. */
export type RepoLink =
  | {
      ok: true;
      /** Its address, for the kind of access asked */
      url: string;
      /** The branch it shows, when there is only one it can be */
      branch: string | null;
      /** Else the ones it can be: "tree/a/b" is the branch a/b, or the folder b of the branch a. To be asked */
      branches: string[];
    }
  | { ok: false; problem: "linkSecret" };

const TWO_LEVELS = new Set(["github.com", "bitbucket.org", "codeberg.org", "gitea.com"]);
const PAGE = /^(tree|blob|raw|blame|commits?|pulls?|issues|releases|actions|wiki)$/;

/**
 * A repository's page on its git host, as copied from the browser (GitHub, GitLab, Bitbucket, Gitea,
 * a folder or a branch of it open or not), read as the address it is cloned from. A GitLab of one's own
 * has groups at any depth: the whole path is taken, unless it says where the page begins. Null for
 * anything that isn't such a link. Over ssh the host may listen elsewhere: shown to be checked, never
 * taken silently.
 */
export function readRepoLink(raw: string, kind: AccessKind): RepoLink | null {
  const s = raw.trim();
  if (linkCredential(s)) return { ok: false, problem: "linkSecret" };
  let link: URL;
  let parts: string[];
  try {
    link = new URL(s);
    parts = link.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  } catch {
    return null;
  }
  if (link.protocol !== "https:" && link.protocol !== "http:") return null;
  const dash = parts.indexOf("-");
  const named = parts.findIndex((p) => p.endsWith(".git"));
  const gitea = parts[2] === "src" && /^(branch|commit|tag)$/.test(parts[3] ?? "");
  const two = TWO_LEVELS.has(link.hostname) || gitea || PAGE.test(parts[2] ?? "");
  const at = dash >= 0 ? dash : named >= 0 ? named + 1 : two ? Math.min(parts.length, 2) : parts.length;
  const project = parts.slice(0, at);
  if (project.length < 2) return null;
  const page = parts.slice(dash >= 0 ? dash + 1 : at);
  // What follows "tree", "blob" or "src/branch": the branch, then a folder or a file.
  const after = page[0] === "src" && page[1] === "branch" ? page.slice(2) : page[0] === "tree" || page[0] === "blob" || (page[0] === "src" && !gitea) ? page.slice(1) : [];
  // The last part of a blob is its file.
  const last = page[0] === "blob" ? after.length - 1 : after.length;
  const branches = after.slice(0, Math.max(last, 0)).map((_, i) => after.slice(0, i + 1).join("/"));
  const path = `${project.join("/").replace(/\.git$/, "")}${project.includes("_git") ? "" : ".git"}`;
  return { ok: true, url: kind === "ssh" ? `git@${link.hostname}:${path}` : `https://${link.host}/${path}`, branch: branches.length === 1 ? branches[0] : null, branches: branches.length > 1 ? branches : [] };
}

/** The same for the form there is until it asks (null: not a link, or one not to be taken): the shortest branch it can be. */
export function repoFromLink(raw: string): { url: string; branch: string | null } | null {
  const link = readRepoLink(raw, "ssh");
  return link?.ok ? { url: link.url, branch: link.branch ?? link.branches[0] ?? null } : null;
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
  "provisioningOff", // SCIM keeps their account, and their provider is off or has no token in use: signing in again doesn't help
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
