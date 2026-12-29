// The history tools over a repository's bare copy (docs/work/reference-code.md): who changed what, and
// when. Fixed git commands (git.ts readHistory: no key, no network, nothing of the repository's own
// run), what was asked only as values. The history holds every file ever committed, those never read
// too: a commit's files are always listed first, kept to the ones that may be read, and only those,
// named one by one as literal paths, are ever asked for with their contents. Names, never emails.
import { ToolError, placed, type Copy } from "./files";
import type { Git } from "./git";
import { BLAME_LINES_MAX, capAnswer, type RepoToolArgs } from "../tools";

export type History = Copy & {
  /** The bare repository */
  history: string;
  /** The commit read */
  commit: string;
  git: Pick<Git, "readHistory">;
  /** Whether a commit may be shown: on the branch followed, or on the version read */
  known: (commit: string) => Promise<boolean>;
};

const GIT_MS = 5 * 60_000;
const FILES_SHOWN = 300;

const run = async (h: History, args: readonly string[]): Promise<string> => {
  try {
    return await h.git.readHistory(h.history, args, GIT_MS);
  } catch (e) {
    const killed = e instanceof Error && /ETIMEDOUT|SIGTERM|maxBuffer/i.test(e.message);
    throw new ToolError(killed ? "too much to go through: narrow it with path, since or limit" : "git could not answer that");
  }
};

/** An address in a commit's words is a person's: left out (a name stays). */
export const withoutEmails = (text: string): string => text.replace(/\s*<[^<>\s@]+@[^<>\s]+>/g, "").replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "(email)");

async function resolved(h: History, rev: string): Promise<string> {
  const commit = (await h.git.readHistory(h.history, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], GIT_MS).catch(() => "")).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit) || !(await h.known(commit))) throw new ToolError(`${rev}: no such commit on this branch`);
  return commit;
}

type Change = { status: string; path: string; from: string | null };

/** git's `--name-status -z`: a status, then a path (two for a rename or a copy). */
export function changesOf(fields: readonly string[]): Change[] {
  const out: Change[] = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++];
    if (!status) continue;
    if (/^[RC]\d*$/.test(status)) {
      const from = fields[i++] ?? "";
      out.push({ status: status[0], path: fields[i++] ?? "", from });
    } else out.push({ status: status[0], path: fields[i++] ?? "", from: null });
  }
  return out;
}

const SAID: Readonly<Record<string, string>> = { A: "added", M: "changed", D: "deleted", R: "renamed", C: "copied", T: "type changed" };
const readable = (h: Copy, c: Change) => !h.denied(c.path.split("/"));
/** A change in words; the old name only when that one may be read too. */
const changeLine = (h: Copy, c: Change) => `${SAID[c.status] ?? c.status} ${c.path}${c.from && !h.denied(c.from.split("/")) ? ` (was ${c.from})` : ""}`;

/** Under a path asked: the file itself or anything in the folder. */
const under = (rel: string | null) => (c: Change) => !rel || c.path === rel || c.path.startsWith(`${rel}/`) || c.from === rel;

/** What changed between two commits (or in a first commit), kept to what may be read. */
async function changes(h: History, base: string | null, head: string, rel: string | null): Promise<{ kept: Change[]; hidden: number }> {
  const out = await run(h, ["diff-tree", "-r", "-z", "-M", "--no-commit-id", "--name-status", ...(base ? [base, head] : ["--root", head])]);
  const all = changesOf(out.split("\0")).filter(under(rel));
  const kept = all.filter((c) => readable(h, c));
  return { kept, hidden: all.length - kept.length };
}

async function patchOf(h: History, base: string | null, head: string, files: readonly Change[]): Promise<string> {
  // Both names of a rename, when both may be read: else git shows the file as new, from its own words only.
  const names = files.flatMap((c) => [c.path, ...(c.from && !h.denied(c.from.split("/")) ? [c.from] : [])]);
  return run(h, ["diff-tree", "-r", "-M", "-p", "--no-commit-id", "--no-ext-diff", "--no-textconv", "--no-color", ...(base ? [base, head] : ["--root", head]), "--", ...names]);
}

/** The changed files, then what changed in them. */
async function changesText(h: History, base: string | null, head: string, a: { path?: string; patch: boolean }): Promise<string> {
  const rel = a.path ? placed(h, a.path).rel : null;
  const { kept, hidden } = await changes(h, base, head, rel);
  const list = kept.slice(0, FILES_SHOWN).map((c) => changeLine(h, c));
  if (kept.length > FILES_SHOWN) list.push(`(${kept.length - FILES_SHOWN} more files: name a folder with path)`);
  if (hidden) list.push(`(${hidden} more not readable here)`);
  const head_ = kept.length || hidden ? `Files (${kept.length}):\n${list.join("\n")}` : "No file changed.";
  if (!a.patch || !kept.length) return head_;
  if (kept.length > FILES_SHOWN) return `${head_}\n\n(too many files to show what changed in them: name a file or a folder with path)`;
  return `${head_}\n\n${await patchOf(h, base, head, kept)}`;
}

/** A commit begins with a record separator; its fields, and its files after them, are split by NUL. */
const FORMAT = "--format=%x1e%H%x00%an%x00%aI%x00%s";

export async function log(h: History, a: RepoToolArgs["log"]): Promise<string> {
  const rel = a.path ? placed(h, a.path).rel : "";
  // A file's own story goes on under its older names.
  const isFile = rel !== "" && (await run(h, ["cat-file", "-t", `${h.commit}:${rel}`]).catch(() => "")).trim() === "blob";
  const listing = a.files || a.text !== undefined;
  const out = await run(h, [
    "log",
    FORMAT,
    "-z",
    "--no-color",
    `--max-count=${a.limit + 1}`,
    `--skip=${a.offset}`,
    "--fixed-strings",
    "--regexp-ignore-case",
    ...(a.author ? [`--author=${a.author}`] : []),
    ...(a.message ? [`--grep=${a.message}`] : []),
    ...(a.since ? [`--since=${a.since}T00:00:00`] : []),
    ...(a.until ? [`--until=${a.until}T23:59:59`] : []),
    ...(a.text ? [`-S${a.text}`] : []),
    ...(listing ? ["--name-status", "-M"] : []),
    ...(isFile ? ["--follow"] : []),
    h.commit,
    ...(rel ? ["--", rel] : []),
  ]);
  const commits = out
    .split("\x1e")
    .filter((c) => /^[0-9a-f]{40,64}\0/.test(c))
    .map((c) => {
      const [hash, author, date, subject, ...rest] = c.split("\0");
      return { hash, author, date, subject, changes: changesOf(rest.map((f) => f.replace(/^\n/, ""))) };
    });
  const more = commits.length > a.limit;
  const lines = commits.slice(0, a.limit).flatMap((c) => {
    const kept = c.changes.filter((x) => readable(h, x));
    // Text only ever in files not readable here: nothing says it was found.
    if (a.text !== undefined && kept.length === 0) return [];
    const head = `${c.hash.slice(0, 12)}  ${c.date.slice(0, 10)}  ${c.author}  ${withoutEmails(c.subject)}`;
    return [head, ...(listing ? kept.slice(0, 50).map((x) => `    ${changeLine(h, x)}`) : []), ...(listing && kept.length > 50 ? [`    (${kept.length - 50} more files)`] : [])];
  });
  if (!lines.length) return more ? `(nothing on this page: ask again with offset ${a.offset + a.limit})` : a.offset ? "(no more commits)" : "(no commit)";
  return capAnswer(lines.join("\n") + (more ? `\n(more: ask again with offset ${a.offset + a.limit})` : ""), "ask for fewer with limit, or go on with offset");
}

export async function show(h: History, a: RepoToolArgs["show"]): Promise<string> {
  const commit = await resolved(h, a.revision);
  const [hash, parents, author, date, body] = (await run(h, ["show", "-s", "--no-color", "--format=%H%x00%P%x00%an%x00%aI%x00%B", commit])).split("\0");
  const [parent, ...others] = (parents ?? "").split(" ").filter(Boolean);
  const head = [`commit ${hash}`, `Author: ${author}`, `Date: ${date}`, ...(others.length ? [`Merge: compared with its first parent, ${parent.slice(0, 12)}`] : []), "", withoutEmails((body ?? "").trim())].join("\n");
  return capAnswer(`${head}\n\n${await changesText(h, parent ?? null, commit, a)}`, "name a file or a folder with path");
}

export async function diff(h: History, a: RepoToolArgs["diff"]): Promise<string> {
  const base = await resolved(h, a.base);
  const head = a.head ? await resolved(h, a.head) : h.commit;
  return capAnswer(`From ${base.slice(0, 12)} to ${head.slice(0, 12)}\n\n${await changesText(h, base, head, a)}`, "name a file or a folder with path");
}

export async function blame(h: History, a: RepoToolArgs["blame"]): Promise<string> {
  const { rel } = placed(h, a.path);
  if ((await run(h, ["cat-file", "-t", `${h.commit}:${rel}`]).catch(() => "")).trim() !== "blob") throw new ToolError(`${rel || "/"}: not a file there, or not readable here`);
  const from = a.from ?? 1;
  const to = Math.min(a.to ?? from + BLAME_LINES_MAX - 1, from + BLAME_LINES_MAX - 1);
  if (to < from) throw new ToolError(`"to" comes before "from"`);
  const out = await h.git.readHistory(h.history, ["blame", "-w", "--porcelain", `-L${from},${to}`, h.commit, "--", rel], GIT_MS).catch(() => {
    throw new ToolError(`${rel}: no lines there (is it shorter than ${from} lines?)`);
  });
  const authors = new Map<string, { author: string; day: string }>();
  const lines: string[] = [];
  let at = { commit: "", line: 0 };
  let author = "";
  let last = "";
  for (const l of out.split("\n")) {
    const head = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(l);
    if (head) at = { commit: head[1], line: Number(head[2]) };
    else if (l.startsWith("author ")) author = l.slice(7);
    else if (l.startsWith("author-time ")) authors.set(at.commit, { author, day: new Date(Number(l.slice(12)) * 1000).toISOString().slice(0, 10) });
    else if (l.startsWith("\t")) {
      const who = authors.get(at.commit);
      // The commit said once for the lines in a row that come from it.
      if (at.commit !== last) lines.push(`${at.commit.slice(0, 12)}  ${who?.day ?? ""}  ${who?.author ?? ""}`);
      last = at.commit;
      lines.push(`${String(at.line).padStart(6)}  ${l.slice(1).replace(/\r$/, "").slice(0, 500)}`);
    }
  }
  const end = at.line;
  return capAnswer(`${rel} (lines ${from}-${end}, each group under the commit that last changed it)\n${lines.join("\n")}${end === to && a.to === undefined ? `\n(there may be more: ask again from ${to + 1})` : ""}`, "ask for fewer lines with from and to");
}
