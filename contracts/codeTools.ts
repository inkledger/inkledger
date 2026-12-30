// The rules every reader of a repository applies, on the server and on the repositories runner:
// which paths stay inside it, what is never shown, and how a deny glob reads.

/**
 * The names of the code tools the Desk's chat had before 0.3.7: a page from before may still
 * send them, so they are accepted (and ignored) for one more release.
 */
export const CODE_TOOLS = ["ls", "find", "grep", "read", "git_log", "git_show"] as const;

const PRIVATE_DIRS = [".git", ".hg", ".svn", ".ssh", ".gnupg", ".aws", ".azure", ".docker", ".kube"];
const PRIVATE_FILES = [".npmrc", ".netrc", ".pypirc", ".git-credentials", ".envrc", ".pgpass", ".htpasswd", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const PRIVATE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".p8", ".gpg", ".tfstate", ".tfstate.backup"];
const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template"];

/** Always left out of a checkout, whatever the repository says: what would configure an agent reading it. */
export const ALWAYS_DENIED: readonly string[] = [".claude/**", ".mcp.json", "**/.claude/**", "**/.mcp.json"];

/** What isPrivateName leaves out, as globs: told to a reader beside a repository's own, or a file not found reads as one that never was. */
export const PRIVATE_GLOBS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  ...PRIVATE_DIRS.filter(d => ![".git", ".hg", ".svn"].includes(d)).map(d => `**/${d}/**`),
  ...PRIVATE_FILES.map(f => `**/${f}`),
  ...PRIVATE_EXTENSIONS.map(e => `**/*${e}`),
];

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

/**
 * A path inside a repository as its segments ([] for the root), or null when it could
 * leave it: absolute, a drive letter, home, `..`, control characters or `:` (Windows
 * streams). Backslashes are separators, as on Windows.
 */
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
