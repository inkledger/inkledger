// The server's copies of the repositories and who reads them (docs/work/reference-code.md): what the
// settings and the agent API answer. Plain types only (no zod on the client).

/** The runner that keeps the copies: ready, none set up, not answering, or older than they are. */
export type CopiesRunner = "ok" | "off" | "down" | "outdated";

/** Why a repository's copy isn't brought up to date: the runner's reasons, and the ones it can't be reached for. */
export const COPY_ERRORS = ["hostKey", "repoAuth", "repoUnreachable", "repoRef", "full", "failed", "hostKeyMissing", "keyUnreadable", "host", "unresolved"] as const;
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

/** The roles of the whole server and the teams a repository may be opened to. */
export type RepoReaders = { roles: { id: number; name: string; system: string | null }[]; teams: { id: number; name: string }[] };

/** How the copies stand on the server as a whole. */
export type CopiesStatus = { runner: CopiesRunner; usedBytes: number | null; maxBytes: number | null; full: boolean };

/** A repository a person's agents may read. */
export type CodeSource = {
  id: number;
  name: string;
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
};
/** What a person's agents read: `on` as they chose it, the repositories open to them, and the runner. */
export type CodeSources = { on: boolean; runner: CopiesRunner; repositories: CodeSource[] };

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
