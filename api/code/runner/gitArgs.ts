// What a git command asks, read option by option (docs/work/reference-code.md): full names and the short
// ones git has, each with the value it takes, only the ones listed here. The command git runs is written
// from what was read: nothing typed is passed on as it was. Formats are read too, and shown by history.ts
// from fields git gives apart, so a name never comes with its address. Pure: it runs nothing.
import { wordsOf } from "../gitWords";
import { PAGE } from "./compose";
import { ToolError } from "./found";
import { checkPattern } from "./patterns";

export const GIT_COMMANDS = ["log", "show", "diff", "blame", "shortlog", "rev-list"] as const;
export type GitCommand = (typeof GIT_COMMANDS)[number];

/** A piece of a commit as it is shown: words, or a field of git's. */
export type Piece = { text: string } | { field: Field; pad: number };
/** `%an`-like fields, and two of ours: the parents of a merge, the message indented. */
export type Field = (typeof FIELDS)[number] | "merge" | "message";
const FIELDS = ["H", "h", "T", "t", "P", "p", "an", "ad", "aD", "ar", "at", "ai", "aI", "as", "ah", "cn", "cd", "cD", "cr", "ct", "ci", "cI", "cs", "ch", "s", "b", "B"] as const;
const isField = (name: string): name is (typeof FIELDS)[number] => (FIELDS as readonly string[]).includes(name);

export type GitAsk = {
  command: GitCommand;
  /** Options to run it with, checked */
  options: string[];
  /** Words before "--": revisions, then maybe paths */
  before: string[];
  /** After it: paths */
  after: string[];
  limit: number | null;
  skip: number;
  reverse: boolean;
  /** Ours: this many from the first one, and how many there are. With git it takes a pipe (log --reverse | head) */
  oldest: number | null;
  /** A text added or removed (-S), or a pattern in the lines changed (-G) */
  search: { letter: "S" | "G"; text: string } | null;
  /** Patterns in the message */
  greps: string[];
  patterns: { ignoreCase: boolean; syntax: "basic" | "extended" | "fixed"; all: boolean };
  /** Of log: a range of a file's lines. Of blame: a range alone */
  ranges: { range: string; path: string }[];
  format: Piece[];
  /** One line each: no blank one between them */
  short: boolean;
  /** It shows what changed, so contents are read */
  changes: boolean;
  /** Something of the contents themselves is in what it shows, not only which files changed */
  contents: boolean;
  follow: boolean;
  numbered: boolean;
  summary: boolean;
  /** Every branch was asked for: there is one here, and the answer says so */
  everyBranch: boolean;
  /** Of shortlog: what its groups are named by. None: the author */
  group: Piece[] | null;
  /** Of rev-list: how many, the one thing it is used for here */
  count: boolean;
  /** Of blame: the time beside the day */
  time: boolean;
  /** Taken, but not as git does it: what the answer says of it */
  notes: Set<string>;
};

type Take = (o: GitAsk, value: string) => void;
/** `value`: none, one it needs (after "=" or as the next word), or one it may have (only stuck to it). */
type Option = { value: "none" | "needs" | "may"; take: Take };

const number = (name: string, v: string): number => {
  if (!/^\d{1,9}$/.test(v)) throw new ToolError(`${name}: a number, not "${v}"`);
  return Number(v);
};
const plain = (option: string, also?: (o: GitAsk) => void): Option => ({ value: "none", take: (o) => (o.options.push(option), also?.(o)) });
const changed = (o: GitAsk): void => void (o.changes = o.contents = true);
const shows = (option: string): Option => plain(option, changed);
/** Which files changed, and how: nothing of what is in them. */
const listed = (o: GitAsk): void => void (o.changes = true);
const noop: Option = { value: "none", take: () => undefined };
const EMAILS = "email addresses are never shown: (email) stands for each";
/** Of what shows a name beside its address. */
const named: Option = { value: "none", take: (o) => void o.notes.add("authors are shown by name: email addresses never are") };
const REFS = "no other branch and no tag is kept here, so none is named beside a commit";
/** With an optional number, a percentage among them (-M90%). */
const scored = (name: string, option: string): Option => ({
  value: "may",
  take: (o, v) => {
    if (!/^(\d{1,3}%?)?$/.test(v)) throw new ToolError(`${name}: a percentage, not "${v}"`);
    o.options.push(option + v);
  },
});

const UNITS = "(second|minute|hour|day|week|month|year)s?";
const WHEN = [/^\d{4}-\d{1,2}-\d{1,2}$/, /^\d{4}-\d{1,2}-\d{1,2}[T ]\d{1,2}:\d{2}(:\d{2})?( ?([+-]\d{2}:?\d{2}|Z))?$/, new RegExp(`^\\d{1,5}[ .]${UNITS}[ .]ago$`), new RegExp(`^last[ .]${UNITS}$`), /^(yesterday|today|midnight|now|noon)$/];
/** git reads any words as a date, "now" when it understands none: only the ones it surely does. A day alone is all of it, not from this hour on. */
function when(name: string, v: string, end: boolean): string {
  const s = v.trim();
  if (!WHEN.some((r) => r.test(s))) throw new ToolError(`${name}: a day as 2026-09-01, a time as 2026-09-01T14:00, or "2 weeks ago", not "${v}"`);
  if (s === "today") return end ? "now" : "midnight";
  return WHEN[0].test(s) ? `${s}T${end ? "23:59:59" : "00:00:00"}` : s;
}

const MEDIUM = "commit %H%n%{merge}Author: %an%nDate:   %ad%n%n%{message}";
const PRESETS: Readonly<Record<string, string>> = {
  oneline: "%H %s",
  short: "commit %H%n%{merge}Author: %an%n%n    %s",
  medium: MEDIUM,
  full: "commit %H%n%{merge}Author: %an%nCommit: %cn%n%n%{message}",
  fuller: "commit %H%n%{merge}Author:     %an%nAuthorDate: %ad%nCommit:     %cn%nCommitDate: %cd%n%n%{message}",
  reference: "%h (%s, %as)",
};

/** A format as its pieces, an address as "(email)"; what would cut something is refused by name. */
export function piecesOf(format: string): Piece[] {
  const out: Piece[] = [];
  let pad = 0;
  const say = (text: string) => void out.push({ text });
  for (let rest = format; rest; ) {
    const at = rest.indexOf("%");
    if (at !== 0) {
      say(at < 0 ? rest : rest.slice(0, at));
      rest = at < 0 ? "" : rest.slice(at);
      continue;
    }
    const [whole, name] = /^%(%|n|x[0-9a-fA-F]{2}|\{(?:merge|message)\}|C\([^)]*\)|C(?:red|green|blue|reset)|[<>]\(\d{1,3}\)|a[A-Za-z]|c[A-Za-z]|[A-Za-z])/.exec(rest) ?? [];
    const refuse = (what: string, why: string) => new ToolError(`--format: ${what} ${why}. Use ${FIELDS.map((f) => `%${f}`).join(" ")} %n %x09`);
    if (whole === undefined || name === undefined) throw refuse(rest.slice(0, 12), "isn't one this reads");
    rest = rest.slice(whole.length);
    if (name === "%") say("%");
    else if (name === "n") say("\n");
    else if (name.startsWith("x")) {
      const code = parseInt(name.slice(1), 16);
      if (code !== 9 && code !== 10 && (code < 32 || code > 126)) throw refuse(whole, "isn't a character that can be shown");
      say(String.fromCharCode(code));
    } else if (name === "{merge}" || name === "{message}") out.push({ field: name === "{merge}" ? "merge" : "message", pad: 0 });
    // Colours: none are shown.
    else if (name.startsWith("C") && !isField(name)) continue;
    else if (name.startsWith("<") || name.startsWith(">")) pad = Number(name.slice(2, -1)) * (name.startsWith("<") ? 1 : -1);
    else {
      // The names a .mailmap gives are found by address: the ones in the commit are shown.
      const field = name === "aN" ? "an" : name === "cN" ? "cn" : name;
      if (/^[ac][eElL]$/.test(field) || field === "d" || field === "D") {
        say(field.length === 2 ? "(email)" : "");
        continue;
      }
      if (!isField(field)) throw refuse(whole, "isn't one this reads");
      out.push({ field, pad });
      pad = 0;
    }
  }
  return out;
}

const formatted: Take = (o, v) => {
  const name = v || "medium";
  if (Object.hasOwn(PRESETS, name)) {
    o.format = piecesOf(PRESETS[name]);
    o.short = name === "oneline" || name === "reference";
    return;
  }
  const written = /^(?:t?format:)([^]*)$/.exec(name)?.[1] ?? (name.includes("%") ? name : null);
  if (written === null) throw new ToolError(`--format: "${name}" isn't one this reads. Use ${Object.keys(PRESETS).join(", ")}, or one of your own such as '%h %an %as %s'`);
  o.format = said(o, written);
  o.short = true;
};
/** A format of the reader's own, with what the answer says of it. */
const said = (o: GitAsk, format: string): Piece[] => {
  if (/%[ac][eElL]/.test(format)) o.notes.add(EMAILS);
  if (/%[dD]/.test(format)) o.notes.add(REFS);
  return piecesOf(format);
};

const DIFF_FILTER = /^[ACDMRTXBacdmrtxb]{1,16}$/;
const diffOptions: Record<string, Option> = {
  // Wide enough for any path: git shortens the names to fit a screen.
  "--stat": { value: "may", take: (o) => (o.options.push("--stat=10000,9900", "--stat-graph-width=20"), changed(o)) },
  "--shortstat": shows("--shortstat"),
  "--numstat": shows("--numstat"),
  "--summary": shows("--summary"),
  "--name-only": plain("--name-only", listed),
  "--name-status": plain("--name-status", listed),
  "-p": shows("--patch"),
  "-u": shows("--patch"),
  "--patch": shows("--patch"),
  "--patch-with-stat": { value: "none", take: (o) => (o.options.push("--patch", "--stat=10000,9900", "--stat-graph-width=20"), changed(o)) },
  "-s": plain("--no-patch"),
  "--no-patch": plain("--no-patch"),
  "-U": { value: "needs", take: (o, v) => (o.options.push(`--unified=${number("-U", v)}`), changed(o)) },
  "-w": plain("--ignore-all-space"),
  "--ignore-all-space": plain("--ignore-all-space"),
  "-b": plain("--ignore-space-change"),
  "--ignore-space-change": plain("--ignore-space-change"),
  "--ignore-space-at-eol": plain("--ignore-space-at-eol"),
  "--ignore-cr-at-eol": plain("--ignore-cr-at-eol"),
  "--ignore-blank-lines": plain("--ignore-blank-lines"),
  "-M": scored("-M", "-M"),
  "--find-renames": scored("--find-renames", "-M"),
  "-C": scored("-C", "-C"),
  "--find-copies": scored("--find-copies", "-C"),
  "--no-renames": plain("--no-renames"),
  "--minimal": plain("--minimal"),
  "--patience": plain("--patience"),
  "--histogram": plain("--histogram"),
  "-W": plain("--function-context"),
  "--function-context": plain("--function-context"),
  "--word-diff": {
    value: "may",
    take: (o, v) => {
      if (v !== "" && v !== "plain" && v !== "porcelain") throw new ToolError(`--word-diff: plain or porcelain, not "${v}"`);
      o.options.push(`--word-diff=${v || "plain"}`);
      changed(o);
    },
  },
  "--diff-filter": {
    value: "needs",
    take: (o, v) => {
      if (!DIFF_FILTER.test(v)) throw new ToolError(`--diff-filter: letters such as A, D, M, R, not "${v}"`);
      o.options.push(`--diff-filter=${v}`);
      listed(o);
    },
  },
  "--stat-count": { value: "needs", take: (o, v) => (o.options.push(`--stat-count=${number("--stat-count", v)}`), changed(o)) },
  "--dirstat": {
    value: "may",
    take: (o, v) => {
      if (!/^(?:(?:files|changes|lines|cumulative|noncumulative|\d{1,3}(?:\.\d{1,3})?)(?:,(?!$)|$))*$/.test(v)) throw new ToolError(`--dirstat: files, changes or lines, cumulative, a least percentage, not "${v}"`);
      o.options.push(v ? `--dirstat=${v}` : "--dirstat");
      changed(o);
    },
  },
  // Shown as git does by itself: the commit before and after. What is in one is another repository's.
  "--submodule": {
    value: "may",
    take: (_, v) => {
      if (!["", "short", "log", "diff"].includes(v)) throw new ToolError(`--submodule: short, not "${v}"`);
    },
  },
  "--no-abbrev": noop,
  "--no-color": noop,
  // The hashes of contents would tell the ones never read.
  "--raw": { value: "none", take: (o) => (o.options.push("--name-status"), listed(o), o.notes.add("--raw is given as --name-status: hashes of contents are never shown")) },
};
diffOptions["--unified"] = diffOptions["-U"];

const DATES = ["short", "iso", "iso8601", "iso-strict", "iso8601-strict", "relative", "local", "human", "rfc", "rfc2822", "raw", "unix", "default"];
/** One git gives, or a pattern of its own of days and hours (format:%Y-%m). */
function dated(v: string): string {
  if (!DATES.includes(v) && !/^format(?:-local)?:(?:%[YmdHMSjaAbBVGuwyeFTRZzIpUWCDh%]|[\w :/.,+-]){1,60}$/.test(v)) throw new ToolError(`--date: ${DATES.join(", ")}, or a pattern such as format:%Y-%m, not "${v}"`);
  return v;
}
const date: Option = { value: "needs", take: (o, v) => o.options.push(`--date=${dated(v)}`) };
const formatOptions: Record<string, Option> = {
  "--oneline": { value: "none", take: (o) => ((o.format = piecesOf("%h %s")), (o.short = true)) },
  "--format": { value: "needs", take: formatted },
  "--pretty": { value: "may", take: formatted },
  "--abbrev-commit": { value: "none", take: (o) => (o.format = o.format.map((p) => ("field" in p && p.field === "H" ? { ...p, field: "h" } : p))) },
  "--date": date,
  "--decorate": { value: "may", take: (o) => void o.notes.add(REFS) },
  "--no-decorate": noop,
  "-m": plain("-m", listed),
  "-c": shows("-c"),
  "--cc": shows("--cc"),
};

const searches = (letter: "S" | "G"): Option => ({
  value: "needs",
  take: (o, v) => {
    if (o.search) throw new ToolError("one -S or -G in a command");
    if (v === "") throw new ToolError(`-${letter}: say what to look for`);
    o.search = { letter, text: v };
  },
});
const ignoreCase: Option = { value: "none", take: (o) => (o.patterns.ignoreCase = true) };
const syntax = (s: GitAsk["patterns"]["syntax"]): Option => ({ value: "none", take: (o) => (o.patterns.syntax = s) });
const since: Option = { value: "needs", take: (o, v) => o.options.push(`--since=${when("--since", v, false)}`) };
const until: Option = { value: "needs", take: (o, v) => o.options.push(`--until=${when("--until", v, true)}`) };
const everyBranch: Option = { value: "none", take: (o) => (o.everyBranch = true) };
/** Which commits. */
const walkOptions: Record<string, Option> = {
  "--grep": { value: "needs", take: (o, v) => o.greps.push(v) },
  "--all-match": { value: "none", take: (o) => (o.patterns.all = true) },
  "-i": ignoreCase,
  "--regexp-ignore-case": ignoreCase,
  "-E": syntax("extended"),
  "--extended-regexp": syntax("extended"),
  "-F": syntax("fixed"),
  "--fixed-strings": syntax("fixed"),
  // As git does: by the address too, which is never shown.
  "--author": { value: "needs", take: (o, v) => o.options.push(`--author=${v}`) },
  "--since": since,
  "--after": since,
  "--until": until,
  "--before": until,
  "--merges": plain("--merges"),
  "--no-merges": plain("--no-merges"),
  "--first-parent": plain("--first-parent"),
  "--full-history": plain("--full-history"),
  "--max-parents": { value: "needs", take: (o, v) => o.options.push(`--max-parents=${number("--max-parents", v)}`) },
  "--min-parents": { value: "needs", take: (o, v) => o.options.push(`--min-parents=${number("--min-parents", v)}`) },
  "--all": everyBranch,
  "--branches": everyBranch,
  "--remotes": everyBranch,
};

const lineRange: Option = {
  value: "needs",
  take: (o, v) => {
    const [, range, path] = /^(\d{1,9}(?:,[+-]?\d{1,9}|,)?|,\d{1,9}|:[^:]{1,500}):(.+)$/.exec(v) ?? [];
    if (range === undefined || path === undefined) throw new ToolError(`-L: lines of a file as 10,40:src/a.ts, or a function as :name:src/a.ts, not "${v}"`);
    o.ranges.push({ range, path });
    changed(o);
  },
};
const blameRange: Option = {
  value: "needs",
  take: (o, v) => {
    if (!/^(?:\d{1,9}(?:,[+-]?\d{1,9}|,)?|,\d{1,9}|:[^:]{1,500}|\/[^/]{1,500}\/(?:,\+\d{1,9})?)$/.test(v)) throw new ToolError(`-L: lines as 10,40 or 10,+5, or a function as :name, not "${v}"`);
    o.ranges.push({ range: v, path: "" });
  },
};
const grouped: Option = {
  value: "needs",
  take: (o, v) => {
    if (o.group) throw new ToolError("one --group in a command");
    const format = v === "author" ? "%an" : v === "committer" ? "%cn" : (/^format:([^]+)$/.exec(v)?.[1] ?? (v.includes("%") ? v : null));
    if (format === null) throw new ToolError(`--group: author, committer or a format such as format:%as, not "${v}"`);
    o.group = said(o, format);
  },
};
const count = (name: string): Option => ({ value: "needs", take: (o, v) => (o.limit = number(name, v)) });

const OPTIONS: Record<GitCommand, Record<string, Option>> = {
  log: {
    ...diffOptions,
    ...formatOptions,
    ...walkOptions,
    "-S": searches("S"),
    "-G": searches("G"),
    "-L": lineRange,
    "-n": count("-n"),
    "--max-count": count("--max-count"),
    "--skip": { value: "needs", take: (o, v) => (o.skip = number("--skip", v)) },
    "--oldest": { value: "needs", take: (o, v) => (o.oldest = number("--oldest", v)) },
    "--follow": plain("--follow", (o) => (o.follow = true)),
    "--reverse": { value: "none", take: (o) => (o.reverse = true) },
    "--no-walk": plain("--no-walk"),
    "--topo-order": plain("--topo-order"),
    "--date-order": plain("--date-order"),
    "--author-date-order": plain("--author-date-order"),
  },
  show: { ...diffOptions, ...formatOptions },
  diff: { ...diffOptions, "-R": plain("-R") },
  blame: { "-L": blameRange, "-e": named, "--show-email": named, "-w": plain("-w"), "-M": scored("-M", "-M"), "-C": scored("-C", "-C"), "--first-parent": plain("--first-parent"), "--date": { value: "needs", take: (o, v) => (o.time = !/^(?:short|format)/.test(dated(v))) } },
  "rev-list": { ...walkOptions, "--count": { value: "none", take: (o) => (o.count = true) }, "-n": count("-n"), "--max-count": count("--max-count") },
  shortlog: {
    ...walkOptions,
    "-s": { value: "none", take: (o) => (o.summary = true) },
    "--summary": { value: "none", take: (o) => (o.summary = true) },
    "-n": { value: "none", take: (o) => (o.numbered = true) },
    "--numbered": { value: "none", take: (o) => (o.numbered = true) },
    "-e": named,
    "--email": named,
    "--group": grouped,
    "--date": date,
  },
};

/** Why some that are asked for often aren't there. */
const WHY: Readonly<Record<string, string>> = {
  "--tags": "no tags are kept here",
  "--graph": "the commits are given one after the other: %p in --format gives their parents",
  "--cached": "there is no working copy here: compare two commits",
  "--staged": "there is no working copy here: compare two commits",
  "--color": "the answer has no colours",
  "-a": "a file that isn't text isn't shown as text",
  "--text": "a file that isn't text isn't shown as text",
};

const refused = (command: GitCommand, option: string): ToolError => {
  const why = WHY[option.split("=")[0]];
  return new ToolError(`${option.slice(0, 100)}: not used here${why ? ` (${why})` : ""}. With git ${command} you can use ${Object.keys(OPTIONS[command]).join(" ")}, each written whole and apart`);
};

/** A command read, or a ToolError with what can be used instead. */
export function readGit(line: string): GitAsk {
  const said = wordsOf(line);
  if (!said.ok) throw new ToolError(said.error);
  const words = said.words[0] === "git" ? said.words.slice(1) : [...said.words];
  if (words[0] === "--no-pager") words.shift();
  const command = GIT_COMMANDS.find((c) => c === words[0]);
  if (!command) throw new ToolError(`git ${(words[0] ?? "").slice(0, 100)}: only ${GIT_COMMANDS.join(", ")} can be used here, the command first. For the files as they are now: code_glob, code_grep and code_read`);
  const o: GitAsk = { command, options: [], before: [], after: [], limit: null, skip: 0, reverse: false, oldest: null, search: null, greps: [], patterns: { ignoreCase: false, syntax: "basic", all: false }, ranges: [], format: piecesOf(MEDIUM), short: false, changes: command === "show" || command === "diff", contents: command === "show" || command === "diff", follow: false, numbered: false, summary: false, everyBranch: false, group: null, count: false, time: false, notes: new Set() };
  const table = OPTIONS[command];
  const known = (name: string): Option | undefined => (Object.hasOwn(table, name) ? table[name] : undefined);
  // What changes the format by itself comes after the format.
  const late: (() => void)[] = [];
  const apply = (name: string, option: Option, value: string) => void (name === "--abbrev-commit" ? late.push(() => option.take(o, value)) : option.take(o, value));
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--") {
      o.after = words.slice(i + 1);
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      o.before.push(word);
      continue;
    }
    const next = (name: string): string => {
      const v = words[++i];
      if (v === undefined) throw new ToolError(`${name}: its value is missing`);
      return v;
    };
    if (word.startsWith("--")) {
      const cut = word.indexOf("=");
      const name = cut < 0 ? word : word.slice(0, cut);
      const option = known(name);
      if (!option || (option.value === "none" && cut >= 0)) throw refused(command, word);
      apply(name, option, cut >= 0 ? word.slice(cut + 1) : option.value === "needs" ? next(name) : "");
      continue;
    }
    if (/^-\d+$/.test(word) && known("--max-count")) {
      o.limit = number(word, word.slice(1));
      continue;
    }
    const name = word.slice(0, 2);
    const option = known(name);
    if (!option) throw refused(command, word);
    if (option.value !== "none") {
      apply(name, option, word.length > 2 ? word.slice(2) : option.value === "needs" ? next(name) : "");
      continue;
    }
    // Several without a value, written together (-sn).
    for (const letter of word.slice(1)) {
      const one = known(`-${letter}`);
      if (one?.value !== "none") throw refused(command, word);
      apply(`-${letter}`, one, "");
    }
  }
  for (const then of late) then();
  if (command === "rev-list" && !o.count) throw new ToolError("rev-list: only with --count here, for how many there are. For the commits themselves: log --format=%H");
  if (o.oldest !== null && (o.limit !== null || o.skip > 0)) throw new ToolError("--oldest: by itself, without -n or --skip");
  checkPatterns(o);
  return o;
}

/** The patterns git's regex is given, each by the syntax git reads it with: which one is known only at the end. */
function checkPatterns(o: GitAsk): void {
  if (o.patterns.syntax !== "fixed") {
    const extended = o.patterns.syntax === "extended";
    for (const g of o.greps) checkPattern("--grep", g, extended);
    for (const x of o.options) if (x.startsWith("--author=")) checkPattern("--author", x.slice("--author=".length), extended);
  }
  if (o.search?.letter === "G") checkPattern("-G", o.search.text, true);
  for (const { range } of o.ranges) if (/^[:/]/.test(range)) checkPattern("-L", range, false);
}

const HISTORY = /^(?:[0-9a-f]{4,64}|HEAD|@)(?:[~^]\d*)*$|\.\./i;
/** Whether a path names one file: a folder may be most of the repository. */
const isFile = (path: string): boolean => /[^/]\.\w+$/.test(path) && !/[*?[]/.test(path);
/**
 * Whether a command goes through most of the history's contents: a text looked for in it, or the changes of
 * more commits than a page, but for files named one by one. On two cores, over an invented history of 12,000
 * commits and 3,000 files, a page of changes took 1 s, all of them 9 s, a text 7 s.
 */
export function isHeavy(o: GitAsk): boolean {
  if (o.search) return true;
  const copies = o.options.filter((x) => x.startsWith("-C")).length > 1;
  if (o.command === "blame") return copies;
  if (o.command !== "log" || !o.changes) return false;
  const paths = [...o.before.filter((w) => !HISTORY.test(w)), ...o.after, ...o.ranges.map((r) => r.path)];
  if (paths.length > 0 && paths.every(isFile)) return false;
  // Without a number, a page of them is gone through.
  return o.oldest !== null || (o.limit ?? PAGE) + o.skip > (copies ? FEW : PAGE);
}
/** Commits for which every file is looked at, for a copy, as fast as a file is read. */
const FEW = 50;
