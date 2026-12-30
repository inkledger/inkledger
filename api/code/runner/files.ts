// The file tools over one repository's checked-out copy (docs/work/reference-code.md): glob, grep and read.
// The copy is plain files in UTF-8 (no link, no .git, the paths never read left out when it was made);
// `denied` is asked again of every path anyway. What is found has its paths from the repository's root:
// compose.ts makes the answer of it. Nothing is cut here without saying so.
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { CODE_ROOT } from "@contracts/code";
import { globMatch, repoPathParts } from "@contracts/codeTools";
import type { CodeCallArgs } from "../tools";
import { budget, EACH, LINE_COST, type Spend } from "./budget";
import { ANSWER_MAX, decode } from "./child";
import { ToolError, type Found, type FoundFile, type FoundLine, type Missing, type Said } from "./found";
import type { Place } from "./library";
import { MB, MEMORY_MB } from "./machine";
import { linkAt, missingIn, submoduleAt } from "./missing";
import { rgLines } from "./ripgrep";

/** Files given to ripgrep by name at once: a command line holds only so many. */
const NAMES_AT_ONCE = 200;

const gone = (rel: string): Said => (at) => `${at(rel)}: not there, or never read here (code_sources says what is left out)`;
/** Said of the name alone, whatever there is: "not there" would read as "there never was one". */
const byRule = (rel: string): Said => (at) => `${at(rel)}: never read here, by the rules code_sources shows, so this doesn't say whether there is or ever was one. code_git log --name-status -- ${/^[\w./*-]+$/.test(rel) ? rel : `'${rel}'`} tells: which commits touched it, never what is in it`;

/** A path as asked, inside the repository and one that may be read. `listed`: only which commits touched it is asked, and that is told of any. */
export function placed(place: Pick<Place, "denied">, path: string, listed = false): string {
  const parts = path.startsWith(CODE_ROOT) ? null : repoPathParts(path);
  if (!parts) throw new ToolError(path.startsWith(CODE_ROOT) ? `${path}: in another repository than the one this command reads` : `${path}: write a path of the repository, without ".."`);
  const rel = parts.join("/");
  if (!listed && parts.length && place.denied(parts)) throw new ToolError(byRule(rel));
  return rel;
}

/** What is at a path of the copy: nothing outside it, whatever the file system says. */
async function there(place: Place, rel: string, missing: Missing): Promise<{ full: string; dir: boolean; size: number }> {
  const link = linkAt(missing, rel);
  if (link) throw new ToolError((at) => `${at(link.path)}: a symbolic link to ${link.to}, not followed here: read what it leads to by its own path`);
  const full = join(place.files, rel);
  const st = await lstat(full).catch(() => null);
  const real = st ? await realpath(full).catch(() => null) : null;
  const root = await realpath(place.files);
  if (!st || !real || st.isSymbolicLink() || (real !== root && !real.startsWith(root + sep))) throw new ToolError(gone(rel));
  return { full, dir: st.isDirectory(), size: st.size };
}

const splitPath = (p: string) => p.replace(/^\.\//, "").split("/");
/** Where a search starts, as an argument after "--": never read as an option. */
const start = (rel: string) => ["--", rel ? `./${rel}` : "./"];

/** What a search never says: what may not be read, and a link (the copy has its target's name as its content: missing.ts tells it). */
function passedOver(place: Place, missing: Missing): (parts: readonly string[]) => boolean {
  const links = new Set(missing.links.map((l) => l.path));
  return (parts) => links.has(parts.join("/")) || place.denied([...parts]);
}

/** In one order, whatever order ripgrep's threads found them in: a page is always the same page. */
const inOrder = <T extends { path: string }>(list: T[]): T[] => list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

/** A search inside a folder that is another repository's finds nothing here, and says which it is. */
const elsewhere = (missing: Missing, rel: string): Found | null => {
  const sub = submoduleAt(missing, rel);
  return sub && { kind: "files", files: [], total: { files: 0, lines: 0 }, notes: [], missing: { submodules: [sub], links: [], denied: 0, pointers: [] } };
};

export async function glob(place: Place, a: CodeCallArgs["glob"], missing: Missing, signal: AbortSignal): Promise<Found> {
  const rel = placed(place, a.path ?? "");
  const away = elsewhere(missing, rel);
  if (away) return away;
  await there(place, rel, missing);
  // Written whole (tools.ts callWithin): from the repository's root and nowhere else.
  const rooted = a.pattern.startsWith("./");
  const pattern = rooted ? a.pattern.slice(2) : a.pattern;
  const matches = (path: string): boolean => {
    if (rooted) return (pattern.includes("/") || !path.includes("/")) && globMatch(pattern, path);
    // From the folder asked, or from the root: either way of writing the pattern finds it.
    return globMatch(pattern, path) || (rel !== "" && globMatch(pattern, path.slice(rel.length + 1)));
  };
  const files: FoundFile[] = [];
  const spend = budget();
  const skipped = passedOver(place, missing);
  await rgLines(place.files, ["--files", "--null", ...start(rel)], signal, "\0", (piece) => {
    const parts = splitPath(decode(piece));
    const path = parts.join("/");
    if (!matches(path) || skipped(parts)) return;
    spend(EACH + path.length);
    files.push({ path, matches: 0, lines: [], binary: false });
  });
  return { kind: "files", files: inOrder(files), total: { files: files.length, lines: 0 }, notes: [], missing: missingIn(missing, rel) };
}

type RgText = { text?: string; bytes?: string };
const rgText = (t: RgText | undefined): string => (t?.text !== undefined ? t.text : t?.bytes !== undefined ? decode(Buffer.from(t.bytes, "base64")) : "");
type RgEvent = { type: string; data?: { path?: RgText; lines?: RgText; submatches?: { match?: RgText; start?: number }[]; line_number?: number; binary_offset?: number | null } };

/** What matched in each line of an event, in the line it begins in. */
function onlyIn(e: RgEvent, lines: readonly string[]): string[][] {
  const only = lines.map((): string[] => []);
  let line = 0;
  let end = Buffer.byteLength(lines[0]) + 1;
  for (const m of e.data?.submatches ?? []) {
    while ((m.start ?? 0) >= end && line < lines.length - 1) end += Buffer.byteLength(lines[++line]) + 1;
    only[line].push(rgText(m.match).replace(/\r?\n$/, ""));
  }
  return only;
}

/** The matching lines of a search, each file's with the ones around them. */
async function linesOf(place: Place, how: readonly string[], where: readonly string[], signal: AbortSignal, spend: Spend, skipped: ReturnType<typeof passedOver>, only: boolean): Promise<FoundFile[]> {
  const files: FoundFile[] = [];
  let lines: FoundLine[] = [];
  await rgLines(place.files, ["--json", ...how, ...where], signal, "\n", (piece) => {
    const e = JSON.parse(piece.toString("utf8")) as RgEvent;
    if (e.type === "begin") lines = [];
    else if (e.type === "match" || e.type === "context") {
      const text = rgText(e.data?.lines).replace(/\n$/, "");
      spend(text.length);
      // One match may be several lines.
      let n = e.data?.line_number ?? 0;
      const all = text.split("\n");
      const matched = only ? onlyIn(e, all) : null;
      for (const [i, l] of all.entries()) {
        spend(LINE_COST);
        lines.push({ n: n++, match: e.type === "match", text: matched ? "" : l.replace(/\r$/, ""), ...(matched ? { only: matched[i] } : {}) });
      }
    } else if (e.type === "end") {
      const parts = splitPath(rgText(e.data?.path));
      const binary = (e.data?.binary_offset ?? null) !== null;
      const matches = binary ? 1 : lines.reduce((n, l) => (l.match ? n + 1 : n), 0);
      if (!skipped(parts)) files.push({ path: parts.join("/"), matches, lines: binary ? [] : lines, binary });
      lines = [];
    }
  });
  return files;
}

/** A pattern whose answer depends on how a file is written: a character past ASCII, or a byte by its number. */
const PAST_ASCII = /[^\0-\x7f]|\\[xuU]|\(\?[a-zR]*-[a-zR]*u/;

export async function grep(place: Place, a: CodeCallArgs["grep"], missing: Missing, signal: AbortSignal): Promise<Found> {
  const rel = placed(place, a.path ?? "");
  const away = elsewhere(missing, rel);
  if (away) return away;
  await there(place, rel, missing);
  const where = [...(a.glob ? [`--glob=${a.glob}`] : []), ...(a.type ? [`--type=${a.type}`] : []), ...start(rel)];
  const what = [...(a.literal ? ["--fixed-strings"] : []), ...(a.multiline ? ["--multiline", "--multiline-dotall"] : []), a["-i"] ? "--ignore-case" : "--case-sensitive", `--regexp=${a.pattern}`];
  // Only what matches is shown: nothing around it, as grep does.
  const only = a["-o"];
  const [before, after] = only ? [0, 0] : [a["-B"] ?? a["-C"] ?? 0, a["-A"] ?? a["-C"] ?? 0];
  const how = [...(before ? [`--before-context=${before}`] : []), ...(after ? [`--after-context=${after}`] : []), ...what];
  const rest = { notes: [], missing: missingIn(missing, rel) };
  const sum = (files: readonly FoundFile[]) => files.reduce((n, f) => n + f.matches, 0);
  const spend = budget();
  const skipped = passedOver(place, missing);
  const need = a.head_limit ?? 0;
  const asWritten = async (paths: readonly string[]) => {
    if (!PAST_ASCII.test(a.pattern)) return {};
    const known = await place.notUtf8();
    const of = (set: ReadonlySet<string>) => paths.filter((p) => set.has(p)).length;
    return { notUtf8: known ? { windows: of(known.windows), other: of(known.other) } : null };
  };
  if (a.output_mode === "content" && (need === 0 || a.multiline)) {
    const files = inOrder(await linesOf(place, how, where, signal, spend, skipped, only));
    return { kind: "files", files, total: { files: files.length, lines: sum(files) }, ...(await asWritten(files.map((f) => f.path))), ...rest };
  }
  const all: FoundFile[] = [];
  await rgLines(place.files, ["--count", "--with-filename", "--null", ...what, ...where], signal, "\n", (piece) => {
    const cut = piece.indexOf(0);
    const parts = splitPath(decode(piece.subarray(0, cut)));
    if (cut <= 0 || skipped(parts)) return;
    spend(EACH + cut);
    all.push({ path: parts.join("/"), matches: Number(piece.subarray(cut + 1).toString("latin1")) || 0, lines: [], binary: false });
  });
  inOrder(all);
  const written = await asWritten(all.map((f) => f.path));
  if (a.output_mode !== "content") return { kind: "files", files: all, total: { files: all.length, lines: sum(all) }, ...written, ...rest };
  // Only the files the page falls in are read again for their lines.
  const files: FoundFile[] = [];
  let at = 0;
  while (at < all.length && sum(files) < need) {
    const next: string[] = [];
    for (let lines = sum(files); at < all.length && next.length < NAMES_AT_ONCE && lines < need; at++) {
      next.push(`./${all[at].path}`);
      lines += all[at].matches;
    }
    files.push(...inOrder(await linesOf(place, how, ["--", ...next], signal, spend, skipped, only)));
  }
  return { kind: "files", files, total: { files: all.length, lines: sum(files) + sum(all.slice(at)) }, ...(at < all.length ? { paths: all.map((f) => f.path) } : {}), ...written, ...rest };
}

/** The lines of a folder: what is in it, folders first, as a file tree shows them. */
async function listing(place: Place, full: string, rel: string, missing: Missing): Promise<string[]> {
  const inside = (path: string) => path.startsWith(rel ? `${rel}/` : "") && !path.slice(rel ? rel.length + 1 : 0).includes("/");
  const name = (path: string) => path.slice(rel ? rel.length + 1 : 0);
  const subs = new Set(missing.submodules.map((s) => s.path));
  const entries = (await readdir(full, { withFileTypes: true })).filter((e) => {
    const path = rel ? `${rel}/${e.name}` : e.name;
    return !e.isSymbolicLink() && !subs.has(path) && !place.denied(path.split("/"));
  });
  const kept = [
    ...entries.map((e) => ({ dir: e.isDirectory(), text: `${e.name}${e.isDirectory() ? "/" : ""}` })),
    ...missing.submodules.filter((s) => inside(s.path)).map((s) => ({ dir: true, text: `${name(s.path)}/ (a submodule: another repository, at commit ${s.commit.slice(0, 12)})` })),
    ...missing.links.filter((l) => inside(l.path)).map((l) => ({ dir: false, text: `${name(l.path)} (a symbolic link to ${l.to})` })),
  ];
  return kept.sort((x, y) => Number(y.dir) - Number(x.dir) || (x.text < y.text ? -1 : 1)).map((e) => e.text);
}

/** Lines `from` to `to` of a file, and how many it has: read as it comes, only those kept. */
async function linesIn(full: string, from: number, to: number, signal: AbortSignal): Promise<{ lines: string[]; total: number } | "binary" | "tooBig"> {
  const kept: string[] = [];
  let chars = 0;
  let total = 0;
  let rest: Buffer[] = [];
  let first = true;
  const line = (bytes: Buffer) => {
    total++;
    if (total < from || total > to) return;
    const end = bytes.at(-1) === 13 ? bytes.length - 1 : bytes.length;
    kept.push(decode(bytes.subarray(0, end)));
    chars += end + 8;
  };
  try {
    for await (const chunk of createReadStream(full, { signal, highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>) {
      if (first && chunk.subarray(0, 8_192).includes(0)) return "binary";
      first = false;
      let at = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, at)) {
        line(rest.length ? Buffer.concat([...rest, chunk.subarray(at, end)]) : chunk.subarray(at, end));
        rest = [];
        at = end + 1;
        if (chars > ANSWER_MAX) return "tooBig";
      }
      if (at < chunk.length) rest.push(chunk.subarray(at));
      if (rest.length * 256 * 1024 > 2 * ANSWER_MAX) return "tooBig";
    }
  } catch (e) {
    throw signal.aborted ? (signal.reason as Error) : e;
  }
  if (rest.length) line(Buffer.concat(rest));
  return { lines: kept, total };
}

const UTF16 = { fffe: "utf-16le", feff: "utf-16be" } as const;
/** A file Windows wrote in two bytes a character: read whole, null when it isn't one. Each line comes back with its number, which may be more than the line. */
export async function inUtf16(full: string, size: number): Promise<string[] | "tooBig" | null> {
  if (size > ANSWER_MAX) return null;
  const bytes = await readFile(full);
  const label = UTF16[bytes.toString("hex", 0, 2) as keyof typeof UTF16] as string | undefined;
  if (label === undefined) return null;
  const text = new TextDecoder(label).decode(bytes);
  let chars = text.length;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) chars += 8;
  if (chars > ANSWER_MAX) return "tooBig";
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

async function readOne(place: Place, f: CodeCallArgs["read"]["files"][number], missing: Missing, signal: AbortSignal): Promise<{ text: Said; chars: number }> {
  const rel = placed(place, f.file_path);
  const here = await there(place, rel, missing);
  if (here.dir) {
    const entries = await listing(place, here.full, rel, missing);
    const text = entries.join("\n") || "(nothing that may be read)";
    return { text: (at) => `${at(rel).replace(/\/+$/, "")}/ (a folder)\n${text}`, chars: text.length };
  }
  const from = f.offset ?? 1;
  const to = f.limit === undefined ? Number.POSITIVE_INFINITY : from + f.limit - 1;
  let got = await linesIn(here.full, from, to, signal);
  if (got === "binary") {
    const wide = await inUtf16(here.full, here.size);
    if (wide) got = wide === "tooBig" ? wide : { lines: wide.slice(from - 1, to), total: wide.length };
  }
  if (got === "binary") throw new ToolError((at) => `${at(rel)}: not a text file (${here.size} bytes)`);
  if (got === "tooBig") throw new ToolError((at) => `${at(rel)}: ${Math.ceil(here.size / MB)} MB, more than the ${MEMORY_MB.answer} one answer may be: read it in pieces, with offset and limit, or look for what you need with code_grep`);
  const { lines, total } = got;
  if (total === 0) return { text: (at) => `${at(rel)} (an empty file)`, chars: 0 };
  if (from > total) throw new ToolError((at) => `${at(rel)}: ${total} lines, none from ${from}`);
  const text = lines.map((l, i) => `${from + i}\t${l}`).join("\n");
  const pointer = missing.pointers.includes(rel) ? ": a Git LFS pointer, the content itself is not kept here" : "";
  const windows = (await place.notUtf8())?.windows.has(rel) ? "; in Windows-1252 in the repository, shown in UTF-8" : "";
  return { text: (at) => `${at(rel)} (lines ${from}-${from + lines.length - 1} of ${total}${pointer}${windows})\n${text}`, chars: text.length };
}

/** Every file asked, one after the other; one that can't be read says why in its place. */
export async function read(place: Place, a: CodeCallArgs["read"], missing: Missing, signal: AbortSignal): Promise<Found> {
  const files: Extract<Found, { kind: "read" }>["files"] = [];
  const spend = budget();
  for (const f of a.files) {
    const submodule = submoduleAt(missing, f.file_path);
    if (submodule) {
      files.push({ text: (at) => `${at(f.file_path)}: not in this repository`, submodule, error: true });
      continue;
    }
    try {
      const one = await readOne(place, f, missing, signal);
      spend(one.chars);
      files.push({ text: one.text, submodule: null, error: false });
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      files.push({ text: e.said, submodule: null, error: true });
    }
  }
  return { kind: "read", files, notes: [], missing: { submodules: [], links: [], denied: 0, pointers: [] } };
}
