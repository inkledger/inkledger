import { z } from "zod";

/**
 * The code tools of the Desk's chat (docs/work/desk.md, batch 4d): a minimal read-only
 * set in the style of Pi (ls, find, grep, read) plus two git tools. The model asks for
 * them; the user's own machine runs them (the app's Rust commands, or a folder connected
 * in the browser), never the server. Shared by the page, the server and the tests.
 */
export const CODE_TOOLS = ["ls", "find", "grep", "read", "git_log", "git_show"] as const;
export type CodeToolName = (typeof CODE_TOOLS)[number];
/** What a folder connected in a browser can do (no git there). */
export const FILE_TOOLS: readonly CodeToolName[] = ["ls", "find", "grep", "read"];

/** Tool rounds per question; after the last the model gets no tools and must answer. */
export const MAX_TOOL_ROUNDS = 12;
/** A tool result as the model reads it (chars). */
export const TOOL_RESULT_CHARS = 12_000;
/** The automatic extracts sent with a question when the model can't use tools (chars). */
export const EXTRACTS_CHARS = 16_000;
export const READ_LINES = 400;
export const GREP_HITS = 40;
export const FIND_PATHS = 200;
export const LS_ENTRIES = 300;
export const GIT_LOG_MAX = 30;
/** Files bigger than this are not searched or read. */
export const FILE_BYTES_MAX = 1_000_000;
/** Files a search or find walks at most. */
export const WALK_FILES_MAX = 20_000;
/** A line of a hit or a read, as shown (chars). */
export const LINE_CHARS = 400;
/** Folders never walked: version control, dependencies, build output. */
export const SKIPPED_DIRS: readonly string[] = [".git", ".hg", ".svn", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt", ".svelte-kit", ".gradle", ".idea", "coverage", "__pycache__", ".venv", "venv", "obj", ".turbo", ".cache"];

/**
 * A path inside a repository as its segments ([] for the root), or null when it could
 * leave it: absolute, a drive letter, home, `..`, control characters or `:` (Windows
 * streams). Backslashes are separators, as on Windows.
 */
const PRIVATE_DIRS = [".git", ".hg", ".svn", ".ssh", ".gnupg", ".aws", ".azure", ".docker", ".kube"];
const PRIVATE_FILES = [".npmrc", ".netrc", ".pypirc", ".git-credentials", ".envrc", ".pgpass", ".htpasswd", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const PRIVATE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".p8", ".gpg", ".tfstate", ".tfstate.backup"];
const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template"];

/**
 * A file or folder the model never sees: version control (the git tools read history),
 * and what usually holds secrets (.env files, keys, credentials). Examples stay readable.
 * The same rules as `is_private` in src-tauri/src/code.rs.
 */
export function isPrivateName(name: string): boolean {
  const n = name.toLowerCase();
  if (PRIVATE_DIRS.includes(n) || PRIVATE_FILES.includes(n)) return true;
  if ((n === ".env" || n.startsWith(".env.")) && !ENV_EXAMPLES.includes(n)) return true;
  return PRIVATE_EXTENSIONS.some(ext => n.endsWith(ext));
}

export function repoPathParts(path: string): string[] | null {
  const p = path.trim().replace(/\\/g, "/");
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p)) return null;
  const parts = p.split("/").filter(s => s !== "" && s !== ".");
  if (parts[0] === "~") return null;
  if (parts.some(s => s === ".." || s.includes(":") || [...s].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))) return null;
  return parts;
}

const MAX_ALTERNATIVES = 256;

/**
 * A glob's `{a,b}` alternatives spelled out, nested ones too (`{a,{b,c}}` is a, b and c).
 * An unbalanced brace stays a literal character.
 */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  let depth = 0;
  const commas: number[] = [];
  let close = -1;
  for (let i = open; i < glob.length && close < 0; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}" && --depth === 0) close = i;
    else if (glob[i] === "," && depth === 1) commas.push(i);
  }
  if (close < 0) return [glob];
  const head = glob.slice(0, open);
  const bounds = [open, ...commas, close];
  const parts = bounds.slice(1).map((end, k) => glob.slice(bounds[k] + 1, end));
  const out: string[] = [];
  for (const tail of expandBraces(glob.slice(close + 1)))
    for (const part of parts)
      for (const inner of expandBraces(part)) {
        out.push(head + inner + tail);
        if (out.length >= MAX_ALTERNATIVES) return out;
      }
  return out;
}

/** A place in a glob: where it goes without reading (`free`), and on which character (null: any; "notSlash": any but "/"). */
type GlobStep = { free: number[]; on: { reads: string | null; to: number }[] };

/** A glob as steps from the first to the last; null for one whose brace never closes (it matches nothing). */
function globSteps(glob: string): GlobStep[] | null {
  const steps: GlobStep[] = [{ free: [], on: [] }];
  const next = (from?: number): number => {
    steps.push({ free: [], on: [] });
    if (from !== undefined) steps[from].free.push(steps.length - 1);
    return steps.length - 1;
  };
  const read = (from: number, reads: GlobStep["on"][number]["reads"], to = next()): number => {
    steps[from].on.push({ reads, to });
    return to;
  };
  /** Any number of them: a step of its own that stays where it is. */
  const many = (from: number, reads: null | "notSlash"): number => {
    const loop = next(from);
    return read(loop, reads, loop);
  };
  const braces: { start: number; ends: number[] }[] = [];
  let at = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const brace = braces.at(-1);
    if (ch === "*" && glob[i + 1] === "*") {
      const loop = many(at, null);
      if (glob[i + 2] === "/") {
        // `**/` also matches no folder at all.
        const after = read(loop, "/");
        steps[at].free.push(after);
        at = after;
        i += 2;
        // Again and again says no more than once.
        while (glob.startsWith("**/", i + 1)) i += 3;
      } else {
        at = next(loop);
        i += 1;
      }
    } else if (ch === "*") at = next(many(at, "notSlash"));
    else if (ch === "?") at = read(at, "notSlash");
    else if (ch === "{") {
      braces.push({ start: at, ends: [] });
      at = next(at);
    } else if (ch === "," && brace) {
      brace.ends.push(at);
      at = next(brace.start);
    } else if (ch === "}" && brace) {
      braces.pop();
      const join = next(at);
      for (const end of brace.ends) steps[end].free.push(join);
      at = join;
    } else at = read(at, ch.toLowerCase());
  }
  // The last place is the last step, reached from wherever the glob ended.
  next(at);
  return braces.length > 0 ? null : steps;
}

/**
 * Globs read together as one machine over characters. A state is every place reached by then; where each
 * character leads from there is worked out once and kept, so a path takes its own length, however many globs
 * there are. What is kept has a limit: past it, it is worked out anew.
 */
type GlobState = { places: readonly number[]; matches: boolean; to: Map<string, GlobState> };
type GlobMachine = { start(): GlobState; next(from: GlobState, ch: string): GlobState };
const MACHINE_MAX = 100_000;

function machineOf(globs: readonly string[]): GlobMachine {
  const steps: GlobStep[] = [];
  const starts: number[] = [];
  const ends = new Set<number>();
  for (const glob of globs) {
    const own = globSteps(composed(glob));
    if (!own) continue;
    const base = steps.length;
    starts.push(base);
    for (const s of own) steps.push({ free: s.free.map(n => n + base), on: s.on.map(o => ({ reads: o.reads, to: o.to + base })) });
    ends.add(steps.length - 1);
  }
  let states = new Map<string, GlobState>();
  let size = 0;
  const state = (from: Iterable<number>): GlobState => {
    const places = [...reached(steps, from)].sort((a, b) => a - b);
    const key = places.join();
    const known = states.get(key);
    if (known) return known;
    const made: GlobState = { places, matches: places.some(n => ends.has(n)), to: new Map() };
    states.set(key, made);
    size += places.length;
    return made;
  };
  let first = state(starts);
  return {
    start: () => first,
    next(from, ch) {
      const known = from.to.get(ch);
      if (known) return known;
      const low = ch.toLowerCase();
      const then = new Set<number>();
      for (const n of from.places) for (const { reads, to } of steps[n].on) if (reads === null || (reads === "notSlash" ? low !== "/" : reads === low)) then.add(to);
      if (++size > MACHINE_MAX) {
        for (const s of states.values()) s.to.clear();
        states = new Map();
        size = 0;
        first = state(starts);
      }
      const to = state(then);
      from.to.set(ch, to);
      return to;
    },
  };
}

/** One way of writing an accent, whichever a disk or a keyboard has. */
const composed = (text: string): string => text.normalize("NFC");

/** Kept by what made it: the same few are asked of every file of a repository. */
function kept<T>(max: number, make: (key: string) => T): (key: string) => T {
  const all = new Map<string, T>();
  return key => {
    const known = all.get(key);
    if (known !== undefined) return known;
    if (all.size >= max) all.clear();
    const made = make(key);
    all.set(key, made);
    return made;
  };
}
const globMachine = kept(20, glob => machineOf([glob]));

/** The places reached from these without reading anything, themselves included. */
function reached(steps: GlobStep[], from: Iterable<number>): Set<number> {
  const all = new Set(from);
  // A set read while it grows gives the places added too.
  for (const s of all) for (const to of steps[s].free) all.add(to);
  return all;
}

/** A deny glob as it is matched: trimmed, `folder/` read as `folder`. */
export const denyGlob = (glob: string): string => glob.trim().replace(/\/+$/, "");

/**
 * Whether a repository path (its segments) is kept from whoever reads: a private name in any
 * segment, or a deny glob over it or over a folder it is in (with a slash, from the root; without,
 * any one segment). The one rule every reader applies.
 */
export function pathDenied(parts: readonly string[], deny: readonly string[]): boolean {
  return denyRule(JSON.stringify(deny))(parts);
}

/** pathDenied for many paths: the globs are read once. */
export const denies = (deny: readonly string[]): ((parts: readonly string[]) => boolean) => denyRule(JSON.stringify(deny));

const denyRule = kept(20, key => {
  const globs = (JSON.parse(key) as string[]).map(denyGlob).filter(g => g !== "");
  const [rooted, bare] = [machineOf(globs.filter(g => g.includes("/"))), machineOf(globs.filter(g => !g.includes("/")))];
  return (parts: readonly string[]): boolean => {
    if (parts.some(isPrivateName)) return true;
    // Once along the path: at the end of each segment, whether the path so far is matched, or the segment alone.
    let path = rooted.start();
    for (const [i, part] of parts.entries()) {
      if (i > 0) path = rooted.next(path, "/");
      let name = bare.start();
      const text = composed(part);
      for (let k = 0; k < text.length; k++) {
        path = rooted.next(path, text[k]);
        name = bare.next(name, text[k]);
      }
      if (path.matches || name.matches) return true;
    }
    return false;
  };
});

/**
 * A glob over repository paths (`/` separated): `*` and `?` within a segment, `**` across
 * segments, `{a,b}` alternatives (nested too). Without a slash it matches the file name
 * anywhere. An accent is the same however it is written (NFC). The same reading as glob_regex in src-tauri/src/code.rs. Every way through the glob
 * is followed at once, so the time grows with its length times the path's, whatever it holds.
 */
export function globMatch(glob: string, path: string): boolean {
  const machine = globMachine(glob);
  const target = composed(glob.includes("/") ? path : (path.split("/").pop() ?? path));
  let here = machine.start();
  for (let i = 0; i < target.length && here.places.length > 0; i++) here = machine.next(here, target[i]);
  return here.matches;
}

// Models send numbers and booleans as strings now and then: read them leniently.
const int = (min: number, max: number) => z.preprocess(v => (typeof v === "string" && v.trim() !== "" ? Number(v) : v), z.number().int().min(min).max(max));
const flag = z.preprocess(v => v === true || v === "true", z.boolean());
const repo = z.union([z.string().trim().min(1).max(80), z.number().int().min(0).max(99)]);
const path = z.string().max(1000);

export const toolArgSchemas = {
  ls: z.object({ repo, path: path.default("") }),
  find: z.object({ repo, pattern: z.string().trim().min(1).max(200), path: path.default("") }),
  grep: z.object({ repo, query: z.string().min(1).max(200), regex: flag.optional(), glob: z.string().trim().max(200).optional() }),
  read: z.object({ repo, path: path.min(1), from: int(1, 10_000_000).optional(), to: int(1, 10_000_000).optional() }),
  git_log: z.object({ repo, grep: z.string().trim().max(200).optional(), path: path.optional(), limit: int(1, GIT_LOG_MAX).default(10) }),
  // Hex only: never an option, a range or a ref name the shell or git could read otherwise.
  git_show: z.object({ repo, commit: z.string().trim().regex(/^[0-9a-fA-F]{4,40}$/), path: path.optional() }),
} satisfies Record<CodeToolName, z.ZodType>;

export type ToolArgs = { [K in CodeToolName]: z.infer<(typeof toolArgSchemas)[K]> };

/** A call's arguments checked, or why they can't be run (said back to the model). */
export function parseToolArgs<K extends CodeToolName>(name: K, args: unknown): { ok: true; args: ToolArgs[K] } | { ok: false; error: string } {
  const parsed = toolArgSchemas[name].safeParse(args ?? {});
  if (parsed.success) return { ok: true, args: parsed.data as ToolArgs[K] };
  return { ok: false, error: parsed.error.issues.map(i => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ") };
}

export type LsResult = { path: string; entries: { name: string; dir: boolean }[]; truncated: boolean };
export type FindResult = { paths: string[]; truncated: boolean };
export type GrepResult = { hits: { path: string; line: number; text: string }[]; truncated: boolean; files: number };
export type ReadResult = { path: string; from: number; to: number; total: number; lines: string[] };
export type GitLogResult = { commits: { hash: string; date: string; subject: string; files: { status: string; path: string }[] }[] };
export type GitShowResult = { text: string; truncated: boolean };
export type ToolResults = { ls: LsResult; find: FindResult; grep: GrepResult; read: ReadResult; git_log: GitLogResult; git_show: GitShowResult };

/** Text cut to `max` characters, saying so. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const note = `\n(cut here: ${text.length - max} more characters)`;
  return text.slice(0, max - note.length) + note;
}

/** A tool's result as the model reads it: plain lines, capped at TOOL_RESULT_CHARS. */
export function formatToolResult<K extends CodeToolName>(name: K, result: ToolResults[K]): string {
  return capText(resultText(name, result), TOOL_RESULT_CHARS);
}

function resultText(name: CodeToolName, r: ToolResults[CodeToolName]): string {
  if (name === "ls" && "entries" in r) {
    const lines = r.entries.map(e => (e.dir ? `${e.name}/` : e.name));
    return [lines.join("\n") || "(empty folder)", ...(r.truncated ? ["(more entries)"] : [])].join("\n");
  }
  if (name === "find" && "paths" in r) return [r.paths.join("\n") || "(no match)", ...(r.truncated ? ["(more matches: narrow the pattern)"] : [])].join("\n");
  if (name === "grep" && "hits" in r) {
    const lines = r.hits.map(h => `${h.path}:${h.line}: ${h.text.trim()}`);
    return [lines.join("\n") || `(no match in ${r.files} files)`, ...(r.truncated ? ["(more hits: narrow the query or add a glob)"] : [])].join("\n");
  }
  if (name === "read" && "lines" in r) {
    const head = `${r.path}, lines ${r.from}–${r.to} of ${r.total}`;
    const more = r.to < r.total ? `\n(${r.total - r.to} more lines: read from ${r.to + 1})` : "";
    return `${head}\n${r.lines.map((l, i) => `${r.from + i}: ${l}`).join("\n")}${more}`;
  }
  if (name === "git_log" && "commits" in r)
    return r.commits.map(c => [`${c.hash} ${c.date} ${c.subject}`, ...c.files.map(f => `  ${f.status} ${f.path}`)].join("\n")).join("\n") || "(no commit)";
  if (name === "git_show" && "text" in r) return r.truncated ? `${r.text}\n(cut here: the commit goes on)` : r.text;
  return "";
}

/**
 * A glob of paths never read, as an administrator may write one: letters, digits and
 * `. _ - * ? / { } , @ + ~ #` and space, relative, never `..`, braces closed.
 */
export function isSafeDenyGlob(glob: string): boolean {
  const g = glob.trim();
  if (!g || g.length > 200 || g.startsWith("/") || g.split("/").includes("..")) return false;
  if (![...g].every(c => /[\p{L}\p{N}]/u.test(c) || "._-*?/{},@+~# ".includes(c))) return false;
  return [...g].filter(c => c === "{").length === [...g].filter(c => c === "}").length;
}
