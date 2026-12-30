// What an answer adds up to (docs/work/reference-code.md): on a checkout a list goes through a pipe that
// counts it, here there is none. So the answer says it: how many files and in which folders, whichever
// page of them is shown. Pure.
import type { Said } from "./found";

/** From here on a list isn't counted by eye. */
export const MANY = 20;
/** Of the folders, this many are named; then how many more. */
const NAMED = 20;

/** The path a file has now, as git writes one that was renamed: "a/{b => c}/d.ts", "old.ts => new.ts". */
const nowAt = (path: string): string => (path.includes("{") ? path.replace(/\{[^{}]* => ([^{}]*)\}/, "$1").replace("//", "/") : (path.split(" => ").at(-1) ?? path));

const LISTS: readonly { option: string; line: RegExp }[] = [
  { option: "--numstat", line: /^(?:\d+|-)\t(?:\d+|-)\t(.+)$/gm },
  { option: "--stat=", line: /^ (.+?) +\| +(?:\d+|Bin)\b/gm },
  { option: "--name-status", line: /^[A-Z]\d*\t(?:[^\t\n]*\t)?([^\t\n]+)$/gm },
  { option: "--name-only", line: /^(.+)$/gm },
];
// A line of a file's own has a sign or a space before it.
const PATCH = /^diff --(?:git a\/.* b\/|cc |combined )(.+)$/gm;

/** The files named in what changed, as git was asked to show it; null: these options don't name them all. */
export function filesIn(changes: string, options: readonly string[]): string[] | null {
  const has = (option: string) => options.some((o) => o.startsWith(option));
  if (has("--stat-count")) return null;
  const list = LISTS.find((l) => has(l.option));
  if (!list && (has("--shortstat") || has("--summary") || has("--dirstat") || has("--no-patch") || has("--word-diff"))) return null;
  return [...new Set([...changes.matchAll(list?.line ?? PATCH)].map((m) => nowAt(m[1])))];
}

/** Of these paths this many are named. */
const PATHS = 5;
/** The files a wildcard found, when they are more than one: what is counted is of all of them. */
export function together(paths: ReadonlySet<string> | null | undefined, most: number): Said[] {
  if (!paths || paths.size < 2) return [];
  const rest = paths.size - PATHS;
  const how = paths.size > most ? `more than ${most}` : String(paths.size);
  return [(at) => `these commits are of ${how} files together, not of one: ${[...paths].slice(0, PATHS).map(at).join(", ")}${rest > 0 ? ", …" : ""}. For one alone give its path`];
}

/** Of the kinds of file, this many are named. */
const KINDS = 8;
const kindOf = (path: string): string => /[^/](\.[^./]+)$/.exec(path)?.[1] ?? "";

/** How many of each, the most first. */
function counted(names: Iterable<string>): [string, number][] {
  const each = new Map<string, number>();
  for (const n of names) each.set(n, (each.get(n) ?? 0) + 1);
  return [...each].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** "16 .java, 14 .xml": which files a total is of is read from it, and the few that are shown may all be of one kind. */
function byKind(paths: readonly string[]): string {
  const kinds = counted(paths.map(kindOf));
  if (kinds.length === 1) return kinds[0][0] ? `all ${kinds[0][0]}` : "all without an extension";
  const rest = kinds.slice(KINDS).reduce((n, [, x]) => n + x, 0);
  return [...kinds.slice(0, KINDS).map(([kind, n]) => `${n} ${kind || "without an extension"}`), ...(rest > 0 ? [`${rest} of ${kinds.length - KINDS} more kinds`] : [])].join(", ");
}

/** "1618 files in all (1610 .java, 8 .xml): f5/ 1505, crm/ 88": how many, of which kinds, and in which folders from where they part. Null: too few to need it, and all of them shown. */
export function byFolder(paths: readonly string[], cut: boolean, what = "file"): string | null {
  if (paths.length < (cut ? 2 : MANY)) return null;
  let common = paths[0].slice(0, paths[0].lastIndexOf("/") + 1);
  for (const p of paths) while (!p.startsWith(common)) common = common.slice(0, common.lastIndexOf("/", common.length - 2) + 1);
  const folders = counted(paths.map((p) => p.slice(common.length, p.indexOf("/", common.length) + 1 || common.length)));
  const all = `${paths.length} ${what}s in all (${byKind(paths)})`;
  if (folders.length < 2) return common ? `${all}, in ${common}` : all;
  const named = folders.slice(0, NAMED).map(([folder, n]) => `${folder || "in no folder"} ${n}`);
  return `${all}${common ? `, in ${common}` : ""}: ${named.join(", ")}${folders.length > NAMED ? `, and ${folders.length - NAMED} more folders with ${folders.slice(NAMED).reduce((n, [, x]) => n + x, 0)}` : ""}`;
}
