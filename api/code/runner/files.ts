// The file tools over one checked-out copy (docs/work/reference-code.md): ls, find, grep and read. The
// copy is plain files (no link, no .git, the paths never read left out when it was made); `denied` is
// asked again of every path anyway, as what may be read can have changed since. ripgrep runs with no
// shell, no config and its options written here; what was asked only ever goes in as a value.
import { spawn } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { globMatch, repoPathParts } from "@contracts/codeTools";
import { capAnswer, READ_LINES_MAX, type RepoToolArgs } from "../tools";

/** The call was wrong or finds nothing it can read: said to whoever asked, as the tool's answer. */
export class ToolError extends Error {}

export type Copy = {
  /** The checked-out files */
  dir: string;
  /** Whether a path (its segments) is kept from whoever reads */
  denied: (parts: readonly string[]) => boolean;
};

const LINE_MAX = 500;
const FILE_MAX = 10 * 1024 * 1024;
/** A search goes on past what a connection waits for (pending.ts), but not for ever. */
const RG_MS = 5 * 60_000;

/** A file's text: UTF-8, else the Windows encoding older sources are in. */
export function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

const shown = (line: string) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}… (${line.length - LINE_MAX} more characters)` : line);

/** A path as asked, inside the copy and one that may be read; what may not reads as not there. */
export function placed(copy: Copy, path: string): { parts: string[]; rel: string } {
  const parts = repoPathParts(path);
  if (!parts) throw new ToolError(`${path}: write a path relative to the repository, without ".."`);
  if (parts.length && copy.denied(parts)) throw new ToolError(`${parts.join("/")}: not there, or not readable here`);
  return { parts, rel: parts.join("/") };
}

/** What is at a path of the copy: nothing outside it, whatever the file system says. */
async function at(copy: Copy, rel: string): Promise<{ full: string; dir: boolean; size: number }> {
  const full = join(copy.dir, rel);
  const st = await lstat(full).catch(() => null);
  const real = st ? await realpath(full).catch(() => null) : null;
  const root = await realpath(copy.dir);
  if (!st || !real || st.isSymbolicLink() || (real !== root && !real.startsWith(root + sep))) throw new ToolError(`${rel || "/"}: not there, or not readable here`);
  return { full, dir: st.isDirectory(), size: st.size };
}

export async function ls(copy: Copy, a: RepoToolArgs["ls"]): Promise<string> {
  const { parts, rel } = placed(copy, a.path);
  const here = await at(copy, rel);
  if (!here.dir) throw new ToolError(`${rel}: a file, not a folder (use read)`);
  const lines: string[] = [];
  const walk = async (full: string, from: readonly string[], level: number): Promise<void> => {
    const entries = await readdir(full, { withFileTypes: true });
    const kept = entries.filter((e) => !e.isSymbolicLink() && !copy.denied([...from, e.name]));
    // Folders first, as a file tree shows them.
    kept.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
    for (const e of kept) {
      lines.push(`${"  ".repeat(level)}${e.name}${e.isDirectory() ? "/" : ""}`);
      if (e.isDirectory() && level + 1 < a.depth) await walk(join(full, e.name), [...from, e.name], level + 1);
    }
  };
  await walk(here.full, parts, 0);
  return capAnswer(lines.join("\n") || "(empty folder)", "list a folder inside, or with a smaller depth");
}

/** ripgrep in the copy, its output given in pieces to `take` until that says enough. Exit 1 is "nothing found". */
function rg(copy: Copy, args: readonly string[], separator: string, take: (piece: Buffer) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", ["--no-config", "--no-messages", "--hidden", "--no-ignore", "--no-follow", "--max-filesize", "10M", ...args], {
      cwd: copy.dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cut = separator.charCodeAt(0);
    let rest: Buffer = Buffer.alloc(0);
    let said = "";
    let enough = false;
    let late = false;
    const timer = setTimeout(() => ((late = true), child.kill("SIGKILL")), RG_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (enough) return;
      const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let from = 0;
      for (let end = all.indexOf(cut); end >= 0; end = all.indexOf(cut, from)) {
        const piece = all.subarray(from, end);
        from = end + 1;
        if (piece.length && !take(piece)) {
          enough = true;
          child.kill("SIGKILL");
          return;
        }
      }
      rest = Buffer.from(all.subarray(from));
    });
    child.stderr.on("data", (chunk: Buffer) => (said = (said + chunk.toString("utf8")).slice(0, 2_000)));
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (enough) return resolve();
      if (late) return reject(new ToolError("the search took too long: narrow it with path, glob or type"));
      if (code === 0 || code === 1) return rest.length ? (take(rest), resolve()) : resolve();
      // ripgrep's own words are about the pattern, the glob or the type; the copy's place is never in them.
      reject(new ToolError(`the search could not run: ${said.split(copy.dir).join("").trim().slice(0, 500) || "ripgrep failed"}`));
    });
  });
}

const splitPath = (p: string) => p.replace(/^\.\//, "").split("/");
/** Where a search starts, as an argument after "--": never read as an option. */
const start = (rel: string) => ["--", rel ? `./${rel}` : "./"];

const pageNote = (total: number, offset: number, count: number, what: string) => {
  const end = offset + count;
  return `\n(${what} ${count ? `${offset + 1}-${end}` : "0"} of ${total}${end < total ? `: go on with offset ${end}` : ""})`;
};

/**
 * Paths in one order, whatever order ripgrep's threads found them in: a page is always the same page.
 * (ripgrep sorts by itself only on one thread, many times slower on a large repository.)
 */
const inOrder = <T extends { path: string }>(list: T[]): T[] => list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

export async function find(copy: Copy, a: RepoToolArgs["find"]): Promise<string> {
  const { rel } = placed(copy, a.path);
  await at(copy, rel);
  const found: { path: string }[] = [];
  await rg(copy, ["--files", "--null", ...start(rel)], "\0", (piece) => {
    const parts = splitPath(decode(piece));
    const path = parts.join("/");
    // From the folder asked, or from the root: either way of writing the pattern finds it.
    const inside = rel ? path.slice(rel.length + 1) : path;
    if ((globMatch(a.pattern, inside) || globMatch(a.pattern, path)) && !copy.denied(parts)) found.push({ path });
    return true;
  });
  if (!found.length) return "(no file matches)";
  const page = inOrder(found).slice(a.offset, a.offset + (a.limit ?? 200));
  return capAnswer(page.map((f) => f.path).join("\n") + pageNote(found.length, a.offset, page.length, "files"), "ask for fewer with limit");
}

type RgText = { text?: string; bytes?: string };
const rgText = (t: RgText | undefined): string => (t?.text !== undefined ? t.text : t?.bytes !== undefined ? decode(Buffer.from(t.bytes, "base64")) : "");
type RgEvent = { type: string; data?: { path?: RgText; lines?: RgText; line_number?: number } };
type FileHits = { path: string; lines: number };

/**
 * Two passes: every thread finds which files match and in how many lines, then, in the files' order,
 * only the ones the page falls in are read again for their lines.
 */
export async function grep(copy: Copy, a: RepoToolArgs["grep"]): Promise<string> {
  const { rel } = placed(copy, a.path);
  await at(copy, rel);
  const how = [...(a.literal ? ["--fixed-strings"] : []), a.ignoreCase ? "--ignore-case" : "--case-sensitive", `--regexp=${a.pattern}`];
  const files: FileHits[] = [];
  await rg(copy, ["--count", "--with-filename", "--null", ...(a.glob ? [`--glob=${a.glob}`] : []), ...(a.type ? [`--type=${a.type}`] : []), ...how, ...start(rel)], "\n", (piece) => {
    const cut = piece.indexOf(0);
    const parts = splitPath(decode(piece.subarray(0, cut)));
    if (cut > 0 && !copy.denied(parts)) files.push({ path: parts.join("/"), lines: Number(piece.subarray(cut + 1).toString("latin1")) || 0 });
    return true;
  });
  if (!files.length) return "(no match)";
  inOrder(files);
  const total = files.reduce((n, f) => n + f.lines, 0);
  if (a.mode !== "content") {
    const page = files.slice(a.offset, a.offset + (a.limit ?? 200));
    const lines = page.map((f) => (a.mode === "files" ? f.path : `${f.path}: ${f.lines}`));
    return capAnswer(`${lines.join("\n")}${pageNote(files.length, a.offset, page.length, "files")}\n(${total} matching lines in all)`, "ask for fewer with limit");
  }
  return linesOf(copy, files, total, how, a);
}

/** The matching lines a page asks for, each file's under its name, with the lines around them. */
async function linesOf(copy: Copy, files: readonly FileHits[], total: number, how: readonly string[], a: RepoToolArgs["grep"]): Promise<string> {
  const limit = a.limit ?? 100;
  // The files the page falls in, and how many of the first one's lines come before it.
  const wanted: FileHits[] = [];
  let before = 0;
  let skip = 0;
  for (const f of files) {
    if (before + f.lines <= a.offset) {
      before += f.lines;
      continue;
    }
    if (before >= a.offset + limit) break;
    if (!wanted.length) skip = a.offset - before;
    wanted.push(f);
    before += f.lines;
  }
  if (!wanted.length) return `(no more matches: ${total} in all)`;
  const byFile = new Map<string, { n: number; match: boolean; text: string }[]>();
  await rg(copy, ["--json", ...(a.context ? [`--context=${a.context}`] : []), ...how, "--", ...wanted.map((f) => `./${f.path}`)], "\n", (piece) => {
    const e = JSON.parse(piece.toString("utf8")) as RgEvent;
    if (e.type !== "match" && e.type !== "context") return true;
    const path = splitPath(rgText(e.data?.path)).join("/");
    const lines = byFile.get(path) ?? [];
    lines.push({ n: e.data?.line_number ?? 0, match: e.type === "match", text: shown(rgText(e.data?.lines).replace(/\r?\n$/, "")) });
    byFile.set(path, lines);
    return true;
  });
  const out: string[] = [];
  let count = 0;
  for (const f of wanted) {
    const lines = byFile.get(f.path) ?? [];
    const matches = lines.filter((l) => l.match).slice(skip, skip + limit - count);
    skip = 0;
    if (!matches.length) continue;
    count += matches.length;
    // A line around a match is shown only for the matches of this page.
    const near = matches.map((m) => m.n);
    const kept = lines.filter((l) => (l.match ? matches.includes(l) : near.some((n) => Math.abs(n - l.n) <= a.context)));
    out.push(`${out.length ? "\n" : ""}${f.path}`);
    kept.forEach((l, i) => {
      if (a.context && i > 0 && l.n > kept[i - 1].n + 1) out.push("  --");
      out.push(`${String(l.n).padStart(6)}${l.match ? ":" : "-"} ${l.text}`);
    });
  }
  return capAnswer(`${out.join("\n")}\n${pageNote(total, a.offset, count, "matching lines")}`, "ask for fewer with limit, or go on with offset");
}

/** A file's lines, numbered. */
async function readOne(copy: Copy, f: RepoToolArgs["read"]["files"][number]): Promise<string> {
  const { rel } = placed(copy, f.path);
  const here = await at(copy, rel);
  if (here.dir) throw new ToolError(`${rel || "/"}: a folder, not a file (use ls)`);
  if (here.size > FILE_MAX) throw new ToolError(`${rel}: ${Math.round(here.size / 1024 / 1024)} MB, too big to read here (use grep)`);
  const bytes = await readFile(here.full);
  if (bytes.subarray(0, 8_192).includes(0)) throw new ToolError(`${rel}: not a text file (${here.size} bytes)`);
  const lines = decode(bytes).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) return `${rel} (empty file)`;
  const from = f.from ?? 1;
  if (from > lines.length) throw new ToolError(`${rel}: ${lines.length} lines, none from ${from}`);
  const to = Math.min(lines.length, f.to ?? from + READ_LINES_MAX - 1, from + READ_LINES_MAX - 1);
  if (to < from) throw new ToolError(`${rel}: "to" comes before "from"`);
  const head = `${rel} (lines ${from}-${to} of ${lines.length})`;
  const body = lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(6)}  ${l.length > 2_000 ? `${l.slice(0, 2_000)}… (${l.length - 2_000} more characters)` : l}`);
  return [head, ...body, ...(to < lines.length && f.to === undefined ? [`(${lines.length - to} more lines: read from ${to + 1})`] : [])].join("\n");
}

/** Every file asked, one after the other; one that can't be read says why in its place. */
export async function read(copy: Copy, a: RepoToolArgs["read"]): Promise<string> {
  const each = await Promise.all(
    a.files.map((f) =>
      readOne(copy, f).then(
        (text) => ({ text, ok: true }),
        (e: unknown) => {
          if (e instanceof ToolError) return { text: e.message, ok: false };
          throw e;
        },
      ),
    ),
  );
  if (each.every((x) => !x.ok)) throw new ToolError(each.map((x) => x.text).join("\n"));
  // Shared out, so a long first file never hides the ones after it.
  const share = Math.floor(60_000 / each.length);
  return each.map((x) => capAnswer(x.text, "read fewer lines with from and to", share)).join("\n\n");
}
