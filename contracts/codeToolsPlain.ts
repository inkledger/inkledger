// globMatch and pathDenied as they were before the globs were read together: the plain reading, one glob and
// one path at a time, kept to compare with (codeTools.test.ts).
import { isPrivateName } from "./codeTools";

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

/** Globs read lately: the same few are asked of every file of a repository. */
const readGlobs = new Map<string, GlobStep[] | null>();
const GLOBS_KEPT = 200;
function stepsOf(glob: string): GlobStep[] | null {
  const known = readGlobs.get(glob);
  if (known !== undefined) return known;
  if (readGlobs.size >= GLOBS_KEPT) readGlobs.clear();
  const steps = globSteps(glob);
  readGlobs.set(glob, steps);
  return steps;
}

/** The places reached from these without reading anything, themselves included. */
function reached(steps: GlobStep[], from: Iterable<number>): Set<number> {
  const all = new Set(from);
  // A set read while it grows gives the places added too.
  for (const s of all) for (const to of steps[s].free) all.add(to);
  return all;
}


const denyGlob = (glob: string): string => glob.trim().replace(/\/+$/, "");

/**
 * Whether a repository path (its segments) is kept from whoever reads: a private name in any
 * segment, or a deny glob over it or over a folder it is in (with a slash, from the root; without,
 * any one segment). The one rule every reader applies.
 */
export function pathDeniedPlainly(parts: readonly string[], deny: readonly string[]): boolean {
  if (parts.some(isPrivateName)) return true;
  const here = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return deny.some(raw => {
    const g = denyGlob(raw);
    return g !== "" && (g.includes("/") ? here.some(p => globMatchPlainly(g, p)) : parts.some(s => globMatchPlainly(g, s)));
  });
}

/**
 * A glob over repository paths (`/` separated): `*` and `?` within a segment, `**` across
 * segments, `{a,b}` alternatives (nested too). Without a slash it matches the file name
 * anywhere. The same reading as glob_regex in src-tauri/src/code.rs. Every way through the glob
 * is followed at once, so the time grows with its length times the path's, whatever it holds.
 */
export function globMatchPlainly(glob: string, path: string): boolean {
  const steps = stepsOf(glob);
  if (!steps) return false;
  const target = glob.includes("/") ? path : (path.split("/").pop() ?? path);
  let here = reached(steps, [0]);
  for (let i = 0; i < target.length && here.size > 0; i++) {
    const ch = target[i].toLowerCase();
    const then: number[] = [];
    for (const s of here) for (const { reads, to } of steps[s].on) if (reads === null || (reads === "notSlash" ? ch !== "/" : reads === ch)) then.push(to);
    here = reached(steps, then);
  }
  return here.has(steps.length - 1);
}

