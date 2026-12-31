// The git tool over one repository's archive (docs/work/reference-code.md): log, show, diff, blame and
// shortlog, read by gitArgs.ts and written again here. The archive has no content that may not be read
// (archive.ts), whatever is asked; what is refused here is so that the answer says why. Only commits the
// version read comes from are found. git gives a commit's fields apart, between marks of this run: the
// name of an author is shown as it is, an address never, a file's own lines are never touched.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ABBREV, refsOf } from "./archive";
import { budget, EACH, LINE_COST, type Spend } from "./budget";
import { ANSWER_MAX, decode, decodeLines, follow, tooBig, whole } from "./child";
import { PAGE, PAGE_CHARS } from "./compose";
import { placed } from "./files";
import { ToolError, type Author, type Commit, type Found, type Missing, type Said } from "./found";
import type { Field, GitAsk, Piece } from "./gitArgs";
import type { Place } from "./library";
import { CORES, searchCacheOn } from "./machine";
import { missingIn, submoduleAt } from "./missing";
import { rgLines } from "./ripgrep";
import { byFolder, filesIn, together as ofPaths } from "./totals";

// Each is looked for once from where a run of its characters begins, never again from inside it: a message
// may be a hundred thousand spaces, and the whole runner waits.
/** An address in a commit's words is a person's: left out, the name beside it stays. */
export const withoutEmails = (text: string): string =>
  text.includes("@") ? text.replace(/(?<![ \t])[ \t]*<[^<>\s@]+@[^<>\s]+>/g, "").replace(/(?<![\p{L}\p{N}._%+-])(?!git@)[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+){0,100}\.\p{L}{2,}(?![\p{L}\p{N}])/gu, "(email)") : text;
/** A name as it is; one that is an address is what comes before the "@". */
export const nameOf = (name: string): string => withoutEmails(name) === name ? name : name.replace(/<?(?<![^\s<>@])([^\s<>@]+)@[^\s<>]+>?/g, "$1");

type Run = { place: Place; signal: AbortSignal; missing: Missing; /** The hashes of the contents left out, as far as they are shown: never said, a short secret could be guessed from its own */ hidden: () => Promise<ReadonlySet<string>> };

function hiddenIn(archive: string): Run["hidden"] {
  let known: Promise<ReadonlySet<string>> | undefined;
  return () => (known ??= refsOf(archive).then((refs) => new Set([...(refs?.excluded.keys() ?? [])].map((h) => h.slice(0, ABBREV)))));
}
/** Changes without the line that gives the hashes of a file before and after, where one is of a content left out. */
const withoutHashes = (changes: string, hidden: ReadonlySet<string>): string =>
  hidden.size === 0 ? changes : changes.replace(/^index ([0-9a-f,]+)\.\.([0-9a-f]+)(?: \d{6})?\n?/gm, (line, from: string, to: string) => ([...from.split(","), to].some((h) => hidden.has(h.slice(0, ABBREV))) ? "" : line));

const start = (r: Run, args: readonly string[]) => r.place.git.started(r.place.archive, ["-c", "core.quotePath=false", "-c", "diff.renames=true", ...args]);

/** git's own words about a command it could not carry out, without where the archive is. */
const failed = async (r: Run, said: string): Promise<ToolError> => {
  const hidden = await r.hidden();
  const words = said.split("\n").filter((l) => /^(fatal|error):/.test(l)).map((l) => l.replace(/^(fatal|error): */, "").replace(/[0-9a-f]{12,64}/g, (h) => (hidden.has(h.slice(0, ABBREV)) ? "a content never read here" : h)));
  return new ToolError(`git could not answer that: ${withoutEmails(words.join("; ").split(r.place.archive).join("")).slice(0, 500) || "it gave no reason"}`);
};

async function out(r: Run, args: readonly string[]): Promise<Buffer> {
  const { code, said, out: bytes } = await whole(start(r, args), r.signal);
  if (code !== 0) throw await failed(r, said);
  return bytes;
}
const ask = async (r: Run, args: readonly string[]): Promise<string | null> => {
  const { code, out: bytes } = await whole(start(r, args), r.signal);
  return code === 0 ? bytes.toString("utf8").trim() : null;
};

// --- revisions and paths
const HASH = /^[0-9a-f]{4,64}$/i;
type Rev = { base: string; steps: string };

/** A revision as it is written, or null when it isn't one of ours: a hash, HEAD, the branch's name, with ~n and ^n after it. */
function revOf(r: Run, word: string): Rev | null {
  const [, base, steps] = /^(.+?)((?:[~^]\d{0,6})*)$/.exec(word) ?? [];
  if (base === undefined || steps === undefined) return null;
  const { branch } = r.place.at;
  if (base === "HEAD" || base === "@" || base === branch || base === `origin/${branch}`) return { base: r.place.at.readCommit, steps };
  return HASH.test(base) ? { base: base.toLowerCase(), steps } : null;
}

/** The commit a revision is, one the version read comes from. */
async function commitOf(r: Run, word: string): Promise<string> {
  const rev = revOf(r, word);
  const none = new ToolError(`${word}: not a commit of ${r.place.at.branch} up to the version this conversation reads (${r.place.at.readCommit.slice(0, 12)}). A revision is a commit's hash, HEAD or ${r.place.at.branch}, with ~n or ^n after it; the hash of a file or folder isn't one`);
  if (!rev) throw none;
  const commit = await ask(r, ["--no-replace-objects", "rev-parse", "--verify", "--quiet", `${rev.base}${rev.steps}^{commit}`]);
  if (commit === null || !/^[0-9a-f]{40,64}$/.test(commit)) throw none;
  if (commit !== r.place.at.readCommit && (await ask(r, ["--no-replace-objects", "merge-base", "--is-ancestor", commit, r.place.at.readCommit])) === null) throw none;
  return commit;
}

type FileAt = { commit: string; path: string };
type Asked = { /** Resolved, as git takes them */ revs: string[]; objects: FileAt[]; paths: string[] };

/** The words of a command told apart: revisions first, then paths, as git does; after "--" only paths. */
async function toldApart(r: Run, a: GitAsk): Promise<Asked> {
  const revs: string[] = [];
  const objects: FileAt[] = [];
  const paths: string[] = [];
  for (const word of a.before) {
    if (paths.length > 0) {
      paths.push(word);
      continue;
    }
    const range = /^(.*?)(\.{2,3})(.*)$/.exec(word);
    if (range && [range[1], range[3]].every((side) => side === "" || revOf(r, side))) {
      const [from, to] = [await commitOf(r, range[1] || "HEAD"), await commitOf(r, range[3] || "HEAD")];
      revs.push(`${from}${range[2]}${to}`);
    } else if (word.startsWith("^") && revOf(r, word.slice(1))) revs.push(`^${await commitOf(r, word.slice(1))}`);
    else if (word.startsWith(":")) throw new ToolError(`${word}: write plain paths, git's ":" forms aren't read here`);
    else if (word.includes(":") && revOf(r, word.slice(0, word.indexOf(":")))) {
      if (a.command !== "show" && a.command !== "diff") throw new ToolError(`${word}: a file at a revision goes with show or diff; for ${a.command}, the revision and then the path`);
      const at = word.indexOf(":");
      objects.push({ commit: await commitOf(r, word.slice(0, at)), path: placed(r.place, word.slice(at + 1)) });
    } else if (revOf(r, word)) revs.push(await commitOf(r, word));
    else if (a.command === "blame" || (await isThere(r, word, listsOnly(a)))) paths.push(word);
    else throw new ToolError(`${word}: neither a revision nor a path of the version read. Before a path that is no longer there write "--"; a revision is a commit's hash, HEAD or ${r.place.at.branch}, with ~n or ^n after it (no other branch and no tag is kept here)`);
  }
  return { revs, objects, paths: [...paths, ...a.after].map((p) => pathOf(r, p, listsOnly(a))) };
}

const WILD = /[*?[\]]/;
/**
 * It tells which commits there are, by whom, and at most the names of the files they touched: as true of a
 * file never read as of any other (without a path the same log names it), and nothing of what is in it.
 */
const listsOnly = (a: GitAsk): boolean => (a.command === "log" || a.command === "shortlog" || a.command === "rev-list") && !a.contents && !a.search && !a.follow && a.ranges.length === 0;
const pathOf = (r: Run, path: string, listed = false): string => {
  if (path.startsWith(":")) throw new ToolError(`${path}: write plain paths, git's ":" forms aren't read here (for both cases of a letter, a path for each)`);
  return placed(r.place, path, listed);
};
/** A path as git takes it: as it is written, or with git's own wildcards. */
const spec = (path: string): string => (WILD.test(path) ? path : `:(literal)${path}`);
const specs = (paths: readonly string[]): string[] => (paths.includes("") ? ["--"] : ["--", ...paths.map(spec)]);

/** What is at a path of a commit: "blob", "tree", "commit" (a submodule), or null. */
async function kindOf(r: Run, commit: string, path: string): Promise<{ kind: string; hash: string } | null> {
  if (path === "") return { kind: "tree", hash: "" };
  const [, kind, hash] = /^\d+ (\w+) ([0-9a-f]+)\t/.exec((await ask(r, ["--no-replace-objects", "--literal-pathspecs", "ls-tree", "-z", commit, "--", path])) ?? "") ?? [];
  return kind === undefined ? null : { kind, hash };
}
const isThere = async (r: Run, word: string, listed: boolean): Promise<boolean> => WILD.test(word) || (await kindOf(r, r.place.at.readCommit, pathOf(r, word, listed))) !== null || submoduleAt(r.missing, pathOf(r, word, listed)) !== null;

// --- commits, as they come
type Fields = Readonly<Record<string, string>>;
type Walk = { command: "log" | "show"; options: readonly string[]; revs: readonly string[]; paths: readonly string[]; /** git's own placeholders wanted */ fields: readonly string[]; /** A text looked for, in each way it may be written in a file */ search: { option: string; bytes: Buffer }[]; /** No content is read: git may use its commit graph */ contentless: boolean; /** The files a wildcard finds, in a list that doesn't show them */ touched?: Set<string> | null };

/** Past this many files a wildcard is a folder's: how many they are says enough. */
const TOUCHED_MAX = 1_000;
/** A wildcard may find a file under several paths, now or in the past: their commits are counted together, which nothing in a list of commits tells. Null: the answer shows the files, or there is no wildcard. */
const touchedBy = (a: GitAsk, paths: readonly string[]): Set<string> | null => (a.changes || a.follow || a.options.some((o) => o.startsWith("--diff-filter")) || !paths.some((p) => WILD.test(p)) ? null : new Set());

/**
 * Commits one after the other: `each` says whether it wants more. A commit begins with a mark no file can
 * know, then each field, closed by a NUL, then what changed.
 */
async function commits(r: Run, w: Walk, search: Walk["search"][number] | null, each: (f: Fields, body: Buffer) => boolean): Promise<void> {
  const mark = Buffer.from(`\0${randomBytes(12).toString("hex")}\0`);
  const format = `--format=tformat:%x00${mark.toString("latin1", 1, mark.length - 1)}%x00${w.fields.map((f) => `%${f}%x00`).join("")}`;
  const args = [...w.options, ...(w.touched ? ["--name-only", "--no-renames"] : []), "--no-color", "--no-ext-diff", "--no-textconv", "--no-decorate", format, ...w.revs, ...specs(w.paths)];
  const before = [...(w.contentless ? ["--no-replace-objects"] : []), ...(search ? ["-c", `core.deltaBaseCacheLimit=${searchCacheOn(CORES)}m`] : [])];
  const record = (bytes: Buffer): boolean => {
    const fields: Record<string, string> = {};
    let at = 0;
    for (const f of w.fields) {
      const end = bytes.indexOf(0, at);
      if (end < 0) throw new Error("a commit cut off");
      fields[f] = decodeLines(bytes.subarray(at, end));
      at = end + 1;
    }
    if (!w.touched) return each(fields, bytes.subarray(at));
    if (w.touched.size <= TOUCHED_MAX) for (const name of decodeLines(bytes.subarray(at)).split("\n")) if (name) w.touched.add(name);
    return each(fields, Buffer.alloc(0));
  };
  const read = async (command: readonly string[]): Promise<void> => {
    let held: Buffer[] = [];
    let begun = false;
    const { code, said, enough } = await follow(start(r, [...before, ...command, ...args]), r.signal, (chunk) => {
      const tail = held.length ? Buffer.concat(held.slice(-2)).subarray(-(mark.length - 1)) : Buffer.alloc(0);
      if (Buffer.concat([tail, chunk]).indexOf(mark) < 0) {
        held.push(chunk);
        if (held.length * 64 * 1024 > 2 * ANSWER_MAX) throw tooBig();
        return true;
      }
      const all = Buffer.concat([...held, chunk]);
      let from = 0;
      for (let at = all.indexOf(mark); at >= 0; at = all.indexOf(mark, from)) {
        if (begun && !record(all.subarray(from, at))) return false;
        begun = true;
        from = at + mark.length;
      }
      held = [Buffer.from(all.subarray(from))];
      return true;
    });
    if (enough) return;
    if (code !== 0) throw await failed(r, said);
    if (begun) record(Buffer.concat(held));
  };
  if (search === null) return read([w.command]);
  if (search.bytes.every((b) => b < 128)) return read([w.command, search.option + search.bytes.toString("latin1")]);
  // A program's arguments are UTF-8 here: other bytes reach git through a file of its own, as an alias.
  const dir = await mkdtemp(join(tmpdir(), "ikl-search-"));
  try {
    const file = join(dir, "config");
    await writeFile(file, aliasOf(w.command, search.option, search.bytes), { mode: 0o600 });
    await read(["-c", `include.path=${file}`, "ikl-search"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** git's config with one alias, a command and one argument of any bytes: quoted once for git's alias (single quotes, nothing special inside), once for its config. */
export function aliasOf(command: string, option: string, bytes: Buffer): Buffer {
  const inner = Buffer.from(`${command} '${option}${bytes.toString("latin1").replaceAll("'", "'\\''")}'`, "latin1").toString("latin1");
  return Buffer.from(`[alias]\n\tikl-search = "${inner.replace(/[\\"]/g, "\\$&")}"\n`, "latin1");
}

/** A character in the Windows encoding, by its code; undefined: not in it. */
const windows = new Map(Array.from({ length: 256 }, (_, b) => [new TextDecoder("windows-1252").decode(Uint8Array.of(b)), b] as const));

/** A text as files may have it written: UTF-8, and the Windows encoding older sources are in. */
export function written(text: string): Buffer[] {
  const utf8 = Buffer.from(text);
  if (utf8.every((b) => b < 128)) return [utf8];
  const bytes = [...text].map((c) => windows.get(c));
  return bytes.every((b): b is number => b !== undefined) ? [utf8, Buffer.from(bytes)] : [utf8];
}

export function searchOf(a: Pick<GitAsk, "search">, paths: readonly string[]): Walk["search"] {
  if (!a.search) return [];
  const { letter, text } = a.search;
  // eslint-disable-next-line no-control-regex -- everything past ASCII
  if (letter === "S" || /^[\x00-\x7f]*$/.test(text)) return written(text).map((bytes) => ({ option: `-${letter}`, bytes }));
  if (paths.length === 0 || paths.includes("")) throw new ToolError(`-G with an accent goes through the whole history many times: add a file or a folder after "--", or use -S with the text as it is written`);
  // git compares bytes: an accent in a [set] would be any of its own, and a * after it would repeat the last one.
  if (text.split("]").slice(0, -1).some((part) => part.includes("[") && /[^\x20-\x7e]/.test(part.slice(part.indexOf("["))))) throw new ToolError("-G: no accent inside [ ]: write (à|è) instead");
  return written(text.replace(/[^\x20-\x7e]/gu, "($&)")).map((bytes) => ({ option: "-G", bytes }));
}

type Walked = Pick<Commit, "hash" | "at" | "head" | "body">;

/** Two lists of the same history in one, each commit once: where they don't say it themselves, the later one first. */
export function merged<T extends { hash: string; at: number }>(a: readonly T[], b: readonly T[], both: (x: T, y: T) => T): T[] {
  const inA = new Set(a.map((x) => x.hash));
  const inB = new Set(b.map((x) => x.hash));
  const out: T[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    const [x, y] = [a.at(i), b.at(j)];
    if (i < a.length && j < b.length && x && y && x.hash === y.hash) [out[out.length], i, j] = [both(x, y), i + 1, j + 1];
    else if (i < a.length && x && (j >= b.length || !y || (!inB.has(x.hash) && (inA.has(y.hash) || x.at >= y.at)))) [out[out.length], i] = [x, i + 1];
    else if (y) [out[out.length], j] = [y, j + 1];
    else break;
  }
  return out;
}

/** The commits a command walks through, no more than `need` (and whether there are more). `soft`: past this many of them, enough is as much as a page. */
async function walk(r: Run, w: Walk, a: GitAsk, need: number, soft: number | null): Promise<{ found: Walked[]; more: boolean; /** With --oldest: how many there are */ of: number }> {
  const left = await byAddress(r, a, w);
  // One for both lists: they are kept side by side.
  const spend = budget();
  const hidden: ReadonlySet<string> = w.contentless ? new Set() : await r.hidden();
  const all = new Set<string>();
  /** Every commit is gone through and the last ones are kept: only they take memory. */
  const oldest = async (search: Walk["search"][number] | null, most: number) => {
    const found: Walked[] = [];
    let size = 0;
    const sizeOf = (c: Walked) => EACH + c.head.length + c.body.length;
    await commits(r, w, search, (fields, body) => {
      if (left?.(fields)) return true;
      all.add(fields.H);
      const commit = { hash: fields.H, at: Number(fields.ct), head: headOf(a.format, fields, budget()), body: withoutHashes(decodeLines(body), hidden).replace(/^\n+/, "").trimEnd() };
      found.push(commit);
      size += sizeOf(commit);
      for (const gone of found.splice(0, found.length - most)) size -= sizeOf(gone);
      if (size > ANSWER_MAX) throw tooBig();
      return true;
    });
    return { found, more: false };
  };
  const one = async (search: Walk["search"][number] | null) => {
    if (a.oldest !== null) return oldest(search, a.oldest);
    const found: Walked[] = [];
    let more = false;
    let page = 0;
    await commits(r, w, search, (fields, body) => {
      if (left?.(fields)) return true;
      if (found.length >= need || (soft !== null && found.length > soft && page > PAGE_CHARS)) {
        more = true;
        return false;
      }
      const text = withoutHashes(decodeLines(body), hidden).replace(/^\n+/, "").trimEnd();
      spend(EACH + text.length);
      const head = headOf(a.format, fields, spend);
      if (found.length >= (soft ?? 0)) page += head.length + text.length;
      found.push({ hash: fields.H, at: Number(fields.ct), head, body: text });
      return true;
    });
    return { found, more };
  };
  if (w.search.length < 2) return { ...(await one(w.search.at(0) ?? null)), of: all.size };
  // One place holds both: at once only where there is a core for each.
  const [first, second] = CORES > 2 ? await together(w.search.map((s) => one(s))) : [await one(w.search[0]), await one(w.search[1])];
  const both = merged(first.found, second.found, (x, y) => (x.body === y.body ? x : { ...x, body: [x.body, y.body].filter(Boolean).join("\n") }));
  // Past the end of a list cut short, the other one alone would leave some out.
  const last = [first, second].filter((l) => l.more).map((l) => l.found.at(-1)?.hash);
  const end = Math.min(...last.map((h) => both.findIndex((c) => c.hash === h)), both.length - 1);
  if (a.oldest !== null) return { found: both.slice(Math.max(0, both.length - a.oldest)), more: false, of: all.size };
  const kept = both.slice(0, Math.min(end + 1, need));
  return { found: kept, more: last.length > 0 || kept.length < both.length, of: all.size };
}

/** Two at once; when one fails both are over before it is said. */
async function together<T>(all: readonly Promise<T>[]): Promise<T[]> {
  const done = await Promise.allSettled(all);
  return done.map((d) => {
    if (d.status === "rejected") throw d.reason;
    return d.value;
  });
}

/** Which of these texts (no "\r" or NUL in them), line by line, each pattern is in. ripgrep's time grows with the text alone, whatever the pattern. */
async function having(r: Run, a: GitAsk, patterns: readonly string[], texts: ReadonlyMap<string, string>): Promise<Set<string>[]> {
  const input = [...texts.values()].map((t) => `${t}\n`).join("");
  // Where each text ends, in lines of them all.
  let total = 0;
  const ends = [...texts].map(([key, text]) => {
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) total++;
    return { key, last: ++total };
  });
  const fixed = a.patterns.syntax === "fixed";
  const out: Set<string>[] = [];
  for (const pattern of patterns) {
    const hits = new Set<string>();
    let i = 0;
    const regex = fixed ? pattern : asRust(pattern, a.patterns.syntax === "extended");
    await rgLines(r.place.files, ["--line-number", "--no-filename", "--text", "--only-matching", "--replace=", ...(fixed ? ["--fixed-strings"] : []), a.patterns.ignoreCase ? "--ignore-case" : "--case-sensitive", `--regexp=${regex}`, "--", "-"], r.signal, "\n", (piece) => {
      // One text, one thread: the lines come in order.
      const line = Number.parseInt(piece.toString("latin1"), 10);
      while (i < ends.length && ends[i].last < line) i++;
      if (i < ends.length) hits.add(ends[i].key);
    }, input);
    out.push(hits);
  }
  return out;
}

/**
 * git looks in a message with the addresses in it. Which commits it finds only by one: those are not
 * found here (null: none can be). Only messages are read, before what changed is.
 */
async function byAddress(r: Run, a: GitAsk, w: Walk): Promise<((f: Fields) => boolean) | null> {
  if (a.greps.length === 0) return null;
  const messages = new Map<string, string>();
  const spend = budget();
  await commits(r, { ...w, command: "log", options: filters(a), paths: [], fields: ["H", "B"], contentless: true }, null, (f) => {
    const shown = withoutEmails(f.B);
    if (shown === f.B) return true;
    spend(EACH + shown.length);
    messages.set(f.H, shown.replace(/[\r\0]/g, " "));
    return true;
  });
  const by = await having(r, a, a.greps, messages);
  return (f) => messages.has(f.H) && !(a.patterns.all ? by.every((m) => m.has(f.H)) : by.some((m) => m.has(f.H)));
}

/** A pattern of grep's as ripgrep writes it: in the basic syntax ( ) { } | + ? are themselves unless a backslash comes before. */
export function asRust(pattern: string, extended: boolean): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "[") {
      // A set goes as it is, its backslashes themselves; "]" may come first in it.
      const end = /^\[\^?\]?(?:\[:\w+:\]|[^\]])*\]/.exec(pattern.slice(i))?.[0];
      if (end === undefined) return pattern;
      out += end.replace(/\\/g, "\\\\").replace(/^(\[\^?)\]/, "$1\\]");
      i += end.length - 1;
    } else if (ch === "\\") {
      const next = pattern[++i] ?? "\\";
      if (next === "<" || next === ">") out += "\\b";
      else out += !extended && "(){}|+?".includes(next) ? next : /[\w\s]/.test(next) && !"bBwWsSdD".includes(next) ? next : `\\${next}`;
    } else out += !extended && "(){}|+?".includes(ch) ? `\\${ch}` : ch;
  }
  return out;
}

// --- a commit as it is shown
const NEEDS: Readonly<Record<"merge" | "message", string>> = { merge: "p", message: "B" };
const asked = (f: Field): string => (f === "merge" || f === "message" ? NEEDS[f] : f);

function shown(field: Field, f: Fields): string {
  const v = f[asked(field)] ?? "";
  if (field === "merge") return v.includes(" ") ? `Merge: ${v}\n` : "";
  if (field === "message") return withoutEmails(v).trimEnd().split("\n").map((l) => (l ? `    ${l}` : "")).join("\n");
  if (field === "an" || field === "cn") return nameOf(v);
  return field === "s" || field === "b" || field === "B" ? withoutEmails(v).trimEnd() : v;
}
const padded = (text: string, pad: number) => (pad >= 0 ? text.padEnd(pad) : text.padStart(-pad));
/** A format may name a field a thousand times, or pad each to a thousand: counted piece by piece. */
function headOf(format: readonly Piece[], f: Fields, spend: Spend): string {
  const texts = new Map<Field, string>();
  const pieces: string[] = [];
  for (const p of format) {
    let text = "text" in p ? p.text : texts.get(p.field);
    if (text === undefined && "field" in p) texts.set(p.field, (text = shown(p.field, f)));
    const piece = "field" in p ? padded(text ?? "", p.pad) : (text ?? "");
    spend(piece.length);
    pieces.push(piece);
  }
  return pieces.join("").trimEnd();
}
const fieldsIn = (format: readonly Piece[]): string[] => format.flatMap((p) => ("field" in p ? [asked(p.field)] : []));
const fieldsOf = (a: GitAsk): string[] => [...new Set(["H", "ct", ...fieldsIn(a.format)])];

/** The options that look in a message. */
const filters = (a: GitAsk): string[] => [
  ...a.greps.map((g) => `--grep=${g}`),
  ...(a.patterns.all ? ["--all-match"] : []),
  ...(a.patterns.ignoreCase ? ["--regexp-ignore-case"] : []),
  ...{ basic: [], extended: ["--extended-regexp"], fixed: ["--fixed-strings"] }[a.patterns.syntax],
];

// --- the commands
/** Options that leave commits out by themselves, whatever is looked for in the others. */
const FEWER = /^--(?:since|until|author|merges|no-merges|first-parent|max-parents|min-parents|diff-filter|no-walk)\b/;
/** Whether every commit there is was looked at, so that finding none means there is none. */
const wholeHistory = (r: Run, a: GitAsk, revs: readonly string[]): boolean => a.limit !== 0 && !a.options.some((o) => FEWER.test(o)) && (a.everyBranch ? !revs.some((x) => /^\^|\.\./.test(x)) : revs.every((x) => x === r.place.at.readCommit));
/** Where a walk begins: the version read when nothing else is said, or when every branch is asked for. */
const walked = (r: Run, a: GitAsk, revs: readonly string[]): readonly string[] => (!a.everyBranch && revs.some((x) => !x.startsWith("^")) ? revs : [r.place.at.readCommit, ...revs]);

/** Whether lines are counted, one of the contents left out among them: its placeholder is a line. */
async function countsLeftOut(r: Run, a: GitAsk, changes: readonly string[]): Promise<boolean> {
  if (!a.options.some((o) => /^--(?:stat|numstat|shortstat|dirstat)/.test(o)) || (await r.hidden()).size === 0) return false;
  return changes.some((c) => c !== "" && (filesIn(c, a.options)?.some((p) => r.place.denied(p.split("/"))) ?? true));
}

/** What an answer about these paths leaves out, and why an empty one is empty. */
async function about(r: Run, a: GitAsk, { revs, paths }: Pick<Asked, "revs" | "paths">, empty: boolean, changes: readonly string[] = []): Promise<{ missing: Missing; notes: Said[] }> {
  const notes: Said[] = [...a.notes].map((n) => () => n);
  if (await countsLeftOut(r, a, changes)) notes.push(() => "a content never read here counts as one line in these numbers, whatever its length");
  if (a.search) {
    const kept = (await r.hidden()).size;
    if (kept > 0) notes.push(() => `${kept} content${kept === 1 ? "" : "s"} of this history ${kept === 1 ? "is" : "are"} never read here (code_sources says by which rules), so not searched either`);
  }
  // Said every time, never only when one was left out: that would tell which addresses there are.
  if (a.greps.length > 0) notes.push(() => "email addresses in commit messages are never shown, so not searched either: --author finds a person by theirs");
  // git's basic syntax: a bare | is looked for as it is, and what one of the two texts finds is missed.
  if (a.patterns.syntax === "basic" && a.greps.some((g) => /(?:^|[^\\])(?:\\\\)*\|/.test(g))) notes.push(() => "without -E a | in --grep is an ordinary character, as in git: add -E for commits with either text");
  if (a.everyBranch) notes.push(() => `one branch of each repository is kept here, ${r.place.at.branch} of this one: what is only on another isn't in this answer`);
  for (const p of paths) if (p !== "" && r.place.denied(p.split("/"))) notes.push((at) => `${at(p)}: its contents are never read here, by the rules code_sources shows: only which commits touched it`);
  const subs = paths.flatMap((p) => submoduleAt(r.missing, p) ?? []);
  if (empty) {
    const all = wholeHistory(r, a, revs);
    notes.push(() => (all ? `looked at the whole history of ${r.place.at.branch} up to ${r.place.at.readCommit.slice(0, 12)}${paths.length ? ", at these paths only" : ""}` : "looked only at the commits this command asks for (its revisions, dates, authors, number), not at the whole history: without them it looks at all of it"));
    for (const p of paths) if (!WILD.test(p) && !submoduleAt(r.missing, p) && (await kindOf(r, r.place.at.readCommit, p)) === null) notes.push((at) => `${at(p)} isn't in the version read${all ? ", and no commit touches it: check the path" : ""}`);
  }
  return { missing: { ...missingIn(r.missing, "\0"), submodules: subs, denied: 0 }, notes };
}

async function log(r: Run, a: GitAsk): Promise<Found> {
  const { revs, paths } = await toldApart(r, a);
  const ranges = a.ranges.map(({ range, path }) => `-L${range}:${pathOf(r, path)}`);
  if (ranges.length && paths.length) throw new ToolError("-L names its file itself: no other path with it");
  if (a.follow && (paths.length !== 1 || WILD.test(paths[0]))) throw new ToolError("--follow: one file, after --");
  const search = searchOf(a, paths);
  const need = a.skip + (a.limit ?? PAGE);
  const contentless = !a.changes && !a.search && !a.follow;
  const w: Walk = { command: "log", options: [...a.options, ...ranges, ...filters(a)], revs: walked(r, a, revs), paths, fields: fieldsOf(a), search, contentless, touched: touchedBy(a, paths) };
  const { found, more, of } = await walk(r, w, a, need, a.limit === null ? a.skip : null);
  return { totals: ofPaths(w.touched, TOUCHED_MAX), kind: "commits", commits: found, page: { skip: a.skip, limit: a.limit }, ...(a.oldest === null ? {} : { oldest: { asked: a.oldest, of } }), more, reverse: a.reverse, short: a.short, ...(await about(r, a, { revs, paths }, found.length === 0, found.map((c) => c.body))) };
}

/** How many commits, as git rev-list --count. */
async function revList(r: Run, a: GitAsk): Promise<Found> {
  const { revs, paths } = await toldApart(r, a);
  const w: Walk = { command: "log", options: [...a.options, ...filters(a)], revs: walked(r, a, revs), paths, fields: ["H"], search: [], contentless: true, touched: touchedBy(a, paths) };
  const left = await byAddress(r, a, w);
  let n = 0;
  const most = a.limit ?? Number.POSITIVE_INFINITY;
  if (most > 0) await commits(r, w, null, (f) => (left?.(f) ? true : ++n < most));
  return { totals: ofPaths(w.touched, TOUCHED_MAX), kind: "count", commits: n, ...(await about(r, a, { revs, paths }, n === 0)) };
}

async function shortlog(r: Run, a: GitAsk): Promise<Found> {
  const { revs, paths } = await toldApart(r, a);
  const by = new Map<string, Author>();
  const spend = budget();
  const add = (f: Fields) => {
    const name = a.group ? headOf(a.group, f, spend) : nameOf(f.an);
    let author = by.get(name);
    if (!author) {
      spend(EACH + name.length);
      by.set(name, (author = { name, commits: 0, subjects: [] }));
    }
    author.commits++;
    if (a.summary) return;
    const subject = withoutEmails(f.s);
    spend(LINE_COST + subject.length);
    author.subjects.push(subject);
  };
  const w: Walk = { command: "log", options: [...a.options, ...filters(a)], revs: walked(r, a, revs), paths, fields: [...new Set(["H", "an", "s", ...fieldsIn(a.group ?? [])])], search: [], contentless: true, touched: touchedBy(a, paths) };
  const left = await byAddress(r, a, w);
  await commits(r, w, null, (f) => (left?.(f) || add(f), true));
  return { totals: ofPaths(w.touched, TOUCHED_MAX), kind: "authors", authors: [...by.values()], page: { numbered: a.numbered, summary: a.summary, grouped: a.group !== null }, ...(await about(r, a, { revs, paths }, by.size === 0)) };
}

/** A file as it was at a commit. */
async function fileAt(r: Run, { commit, path }: FileAt, spend: Spend): Promise<Said> {
  const here = await kindOf(r, commit, path);
  const name = (at: (rel: string) => string) => `${at(path)} at ${commit.slice(0, 12)}`;
  if (here === null) throw new ToolError((at) => `${name(at)}: not there`);
  if (here.kind === "tree") throw new ToolError((at) => `${name(at)}: a folder. A revision and a path give a file; code_read gives a folder's list, as it is now`);
  if (here.kind === "commit") throw new ToolError((at) => `${name(at)}: a submodule, at commit ${here.hash.slice(0, 12)} of another repository`);
  const bytes = await out(r, ["cat-file", "blob", here.hash]);
  if (bytes.subarray(0, 8_192).includes(0)) throw new ToolError((at) => `${name(at)}: not a text file (${bytes.length} bytes)`);
  const text = decode(bytes);
  spend(EACH + text.length);
  return (at) => `${name(at)}\n${text}`;
}

/** How many files changed, and in which folders. */
function totalsOf(changes: string, a: GitAsk): Said[] {
  const said = byFolder(filesIn(changes, a.options) ?? [], false, "changed file");
  return said === null ? [] : [() => said];
}

async function show(r: Run, a: GitAsk): Promise<Found> {
  const { revs, objects, paths } = await toldApart(r, a);
  if (objects.length) {
    if (revs.length || paths.length) throw new ToolError("show: either commits, or files at a revision (<commit>:<path>), not both in a command");
    const texts: Said[] = [];
    const spend = budget();
    for (const o of objects) texts.push(await fileAt(r, o, spend));
    return { kind: "text", text: (at) => texts.map((t) => t(at)).join("\n\n"), notes: [], missing: missingIn(r.missing, "\0") };
  }
  const w: Walk = { command: "show", options: a.options, revs: revs.length ? revs : [r.place.at.readCommit], paths, fields: fieldsOf(a), search: [], contentless: false };
  const { found } = await walk(r, w, a, Number.MAX_SAFE_INTEGER, null);
  const extra = await about(r, a, { revs, paths }, false, found.map((c) => c.body));
  const totals = found.length === 1 ? totalsOf(found[0].body, a) : [];
  const silent = paths.length > 0 && found.every((c) => c.body === "");
  return { kind: "commits", commits: found, page: { skip: 0, limit: Number.POSITIVE_INFINITY }, more: false, reverse: false, short: a.short, totals, missing: extra.missing, notes: [...extra.notes, ...(silent ? [() => "nothing changed there at these paths"] : [])] };
}

async function diff(r: Run, a: GitAsk): Promise<Found> {
  const { revs, objects, paths } = await toldApart(r, a);
  const notes: Said[] = [];
  let between: string[];
  if (objects.length) {
    if (objects.length !== 2 || revs.length || paths.length) throw new ToolError("diff: two files at a revision (<commit>:<path> <commit>:<path>), or two commits and the paths");
    for (const o of objects) if ((await kindOf(r, o.commit, o.path))?.kind !== "blob") throw new ToolError((at) => `${at(o.path)} at ${o.commit.slice(0, 12)}: not a file there`);
    between = objects.map((o) => `${o.commit}:${o.path}`);
  } else {
    if (revs.length === 0) throw new ToolError("diff: say which commits to compare (there is no working copy here): diff <from> <to>, or show <commit> for what one changed");
    if (revs.length > 2 || (revs.length === 2 && revs.some((x) => /^\^|\.\./.test(x)))) throw new ToolError("diff: two commits, or one range");
    const alone = revs.length === 1 && !revs[0].includes("..");
    if (alone) notes.push(() => `compared with the version read, ${r.place.at.readCommit.slice(0, 12)} (there is no working copy here)`);
    between = alone ? [...revs, r.place.at.readCommit] : revs;
  }
  const text = withoutHashes(decodeLines(await out(r, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...a.options, ...between, ...specs(paths)])), await r.hidden()).trimEnd();
  const extra = await about(r, a, { revs, paths }, false, [text]);
  return { kind: "text", text: () => text || "(no difference)", totals: totalsOf(text, a), missing: extra.missing, notes: [...notes, ...extra.notes] };
}

/** A time as git's iso: on the clock of whoever made it. */
function clockOf(seconds: number, zone: string): string {
  const [, sign, hours, minutes] = /^([+-])(\d{2})(\d{2})$/.exec(zone) ?? [];
  const ahead = (sign === "-" ? -60 : 60) * (Number(hours ?? 0) * 60 + Number(minutes ?? 0));
  return `${new Date((seconds + ahead) * 1000).toISOString().slice(0, 19).replace("T", " ")} ${sign === undefined ? "+0000" : zone}`;
}

async function blame(r: Run, a: GitAsk): Promise<Found> {
  const { revs, paths } = await toldApart(r, a);
  if (paths.length !== 1 || revs.length > 1 || (revs.length === 1 && revs[0].startsWith("^"))) throw new ToolError("blame: one file, after a revision if not the version read: blame -L 10,40 <commit> -- src/a.ts");
  const [path] = paths;
  const at = revs.at(0) ?? r.place.at.readCommit;
  const tip = at.split("..").at(-1) ?? at;
  const here = await kindOf(r, tip, path);
  if (here?.kind !== "blob") throw new ToolError((name) => `${name(path)}: ${here ? "not a file" : "not there"} at ${tip.slice(0, 12)}`);
  const bytes = await out(r, ["blame", "--porcelain", ...a.options, ...a.ranges.map((x) => `-L${x.range}`), at, "--", path]);
  const known = new Map<string, { author: string; day: string }>();
  const lines: string[] = [];
  // A commit's name comes again with each group of its lines.
  const spend = budget();
  const say = (line: string) => {
    spend(line.length + LINE_COST);
    lines.push(line);
  };
  let now = { commit: "", line: 0 };
  let when = 0;
  let [author, from, last, first] = ["", path, "", 0];
  for (let i = 0; i < bytes.length; ) {
    const end = bytes.indexOf(10, i);
    const line = bytes.subarray(i, end < 0 ? bytes.length : end);
    i += line.length + 1;
    if (line[0] === 9) {
      const who = known.get(now.commit);
      // The commit said once for the lines in a row that come from it.
      const name = `${now.commit.slice(0, 12)}  ${who?.day ?? ""}  ${who?.author ?? ""}${from === path || r.place.denied(from.split("/")) ? "" : `  (${from})`}`;
      if (name !== last) say(name);
      last = name;
      first ||= now.line;
      say(`${now.line}\t${decode(line.subarray(1)).replace(/\r$/, "")}`);
      continue;
    }
    const text = decode(line);
    const head = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(text);
    if (head) now = { commit: head[1], line: Number(head[2]) };
    else if (text.startsWith("author ")) author = nameOf(text.slice(7));
    else if (text.startsWith("author-time ")) when = Number(text.slice(12));
    else if (text.startsWith("author-tz ")) known.set(now.commit, { author, day: a.time ? clockOf(when, text.slice(10)) : new Date(when * 1000).toISOString().slice(0, 10) });
    else if (text.startsWith("filename ")) from = text.slice(9);
  }
  const extra = await about(r, a, { revs, paths }, false);
  const body = lines.join("\n");
  return { kind: "text", text: (name) => `${name(path)} at ${tip.slice(0, 12)} (lines ${first}-${now.line}, each group under the commit that last changed it)\n${body}`, missing: extra.missing, notes: extra.notes };
}

export const git = (place: Place, a: GitAsk, missing: Missing, signal: AbortSignal): Promise<Found> => ({ log, show, diff, blame, shortlog, "rev-list": revList })[a.command]({ place, missing, signal, hidden: hiddenIn(place.archive) }, a);
