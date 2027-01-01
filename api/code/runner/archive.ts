// The archive people read a repository's history from (docs/work/reference-code.md). Beside the whole
// history (git.ts fetchHistory), used only to fetch, a second bare repository holds the same commits and
// trees and every file's content but the ones that only ever were under paths never read: those are not
// there at all, so no git option can show them. In their place a replacement ref (git replace) leads to
// a line that says so, and blame, -L or --follow go on working. Commits and hashes stay the original ones.
//   That line says nothing of the content, nor of its hash: a short secret could be guessed from it, away
// from here. What is left of it is in the hashes of the folders and commits above, which stay as a clone
// has them: whoever knows all the rest of a folder could still try guesses against its hash (accepted).
//   A content that is, or was, at one path that may be read stays: it can be read from there.
// Made aside and renamed by whoever calls (library.ts); brought up to date in place, the refs last, so a
// reading under way of an earlier commit never sees half of it. Only onwards: on a branch written again
// what the commits it dropped had at a path that may be read may now be only in a file left out, so
// another archive is made, of the new history alone.
import { createHash, randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as breathe } from "node:timers/promises";
import { causeOf } from "./causes";
import { PACKING } from "./git";

/** git started on a repository, no key and no network (git.ts `started`). */
export type StartGit = (args: readonly string[]) => ChildProcess;
export type Denied = (path: string) => boolean;

/** Bump it when what an archive holds changes: the ones made before are made again. */
export const ARCHIVE_VERSION = 3;
/** Past this many packs it is made again rather than added to. */
export const PACKS_MAX = 50;
export const ARCHIVE_TIP = "refs/inkledger/tip";
const REPLACE = "refs/replace/";
/** The file that says up to which commit the contents may come from: written before any of them is, so an update cut off is known too. */
const REACH = "inkledger-reach";

/** As much of a hash as git shows, everywhere. */
export const ABBREV = 12;
/** How what stands for a content begins. */
export const PLACEHOLDER = "[ikl-excluded:";
/** What stands for a content that can't be read: by chance, one for each, so that two are still told apart. The refs remember which is whose. */
const placeholder = (): string => `${PLACEHOLDER}${randomBytes(6).toString("hex")}]\n`;
/** Contents left out, each with the hash of what stands for it. */
type Excluded = ReadonlyMap<string, string>;

export class ArchiveFailure extends Error {}

const BREATH_MS = 10;
/** Lets the rest of the process run when this work has held it for a while. */
export function breather(): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < BREATH_MS) return undefined;
    return breathe().then(() => void (since = performance.now()));
  };
}

const ended = (child: ChildProcess, what: string): Promise<void> => {
  let said = "";
  child.stderr?.setEncoding("utf8").on("data", (d: string) => (said = (said + d).slice(-2_000)));
  const over = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => (code === 0 ? resolve() : reject(new ArchiveFailure(`${what}: ${causeOf(said, signal ?? `exit ${code}`)}`))));
  });
  // Whoever stops reading its output first never comes to wait for its end: that failure is theirs to tell.
  over.catch(() => undefined);
  return over;
};

const out = (child: ChildProcess): Readable => {
  if (!child.stdout) throw new ArchiveFailure("git started without its output");
  return child.stdout;
};

/** Text written to a command as it takes it, then closed. */
async function feed(child: ChildProcess, lines: Iterable<string>): Promise<void> {
  if (!child.stdin) throw new ArchiveFailure("git started without its input");
  const pause = breather();
  async function* chunks() {
    let chunk = "";
    for (const line of lines) {
      chunk += line;
      if (chunk.length < 65_536) continue;
      yield chunk;
      chunk = "";
      await pause();
    }
    if (chunk) yield chunk;
  }
  // A command that stops early says why when it ends (`ended`), not here.
  await pipeline(chunks, child.stdin).catch(() => undefined);
}

async function linesOf(child: ChildProcess, what: string, each: (line: string) => void): Promise<void> {
  const done = ended(child, what);
  const pause = breather();
  for await (const line of createInterface({ input: out(child), crlfDelay: Infinity })) {
    each(line);
    const wait = pause();
    if (wait) await wait;
  }
  await done;
}

/** `-z` output as it comes: its fields, split on NUL across chunks. */
export async function eachField(child: ChildProcess, what: string, each: (field: string) => void): Promise<void> {
  const done = ended(child, what);
  const pause = breather();
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of out(child) as AsyncIterable<Buffer>) {
    const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let from = 0;
    for (let at = all.indexOf(0); at >= 0; at = all.indexOf(0, from)) {
      each(all.toString("utf8", from, at));
      from = at + 1;
      const wait = pause();
      if (wait) await wait;
    }
    rest = all.subarray(from);
  }
  await done;
}

/** Every content the commits of `range` brought, and whether one of the paths it was brought at may be read. */
async function contentsOf(full: StartGit, range: readonly string[], denied: Denied): Promise<Map<string, boolean>> {
  const contents = new Map<string, boolean>();
  const paths = new Map<string, boolean>();
  let hash: string | null = null;
  let expectsPath = false;
  // -c: of a merge, the files that differ from every parent; the others came with one of them.
  await eachField(full(["log", "--raw", "-c", "--root", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--format=", "-z", ...range, "--"]), "listing the contents", (field) => {
    if (!expectsPath) {
      const head = field.trimStart();
      if (head === "") return;
      // ":<mode> <mode> <hash> <hash> <status>"; of a merge as many colons as parents, and one mode and hash more than those.
      const parents = /^:+/.exec(head)?.[0].length ?? 0;
      const words = head.slice(parents).split(" ");
      const [mode, result] = [words[parents], words[2 * parents + 1]];
      if (parents === 0 || words.length !== 2 * parents + 3 || !/^\d{6}$/.test(mode) || !/^[0-9a-f]{40,64}$/.test(result)) throw new ArchiveFailure("listing the contents: a line that can't be read");
      // Nothing there any more, or another repository's commit (a submodule): no content here.
      hash = mode === "000000" || mode === "160000" ? null : result;
      expectsPath = true;
      return;
    }
    expectsPath = false;
    if (hash === null) return;
    let no = paths.get(field);
    if (no === undefined) paths.set(field, (no = denied(field)));
    if (!no) contents.set(hash, true);
    else if (!contents.has(hash)) contents.set(hash, false);
  });
  if (expectsPath) throw new ArchiveFailure("listing the contents: cut off");
  return contents;
}

/** Packs into the archive the commits and trees of `range`, and these contents. */
async function pack(full: StartGit, archive: string, range: readonly string[], contents: Iterable<string>): Promise<void> {
  const objects: string[] = [];
  await linesOf(full(["rev-list", "--objects", "--no-object-names", "--filter=blob:none", ...range, "--"]), "listing the commits", (l) => void objects.push(l));
  const packing = full([...PACKING, "pack-objects", "--quiet", "--delta-base-offset", "--non-empty", join(archive, "objects/pack/pack")]);
  out(packing).resume();
  const done = ended(packing, "packing");
  function* names() {
    for (const o of objects) yield `${o}\n`;
    for (const c of contents) yield `${c}\n`;
  }
  await Promise.all([feed(packing, names()), done]);
}

const blobHash = (text: string, like: string): string => createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** A placeholder for each of these contents written into the archive. */
async function writePlaceholders(read: StartGit, hashes: readonly string[]): Promise<Excluded> {
  const texts = hashes.map(placeholder);
  const standing = new Map(hashes.map((h, i) => [h, blobHash(texts[i], h)]));
  if (hashes.length === 0) return standing;
  const importing = read(["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet", "--done"]);
  out(importing).resume();
  const done = ended(importing, "writing the placeholders");
  function* blobs() {
    for (const text of texts) yield `blob\ndata ${Buffer.byteLength(text)}\n${text}\n`;
    yield "done\n";
  }
  await Promise.all([feed(importing, blobs()), done]);
  return standing;
}

/** The archive's refs, all at once: its tip and what stands for each content left out. */
async function writeRefs(archive: string, tip: string, excluded: Excluded): Promise<void> {
  const file = join(archive, "packed-refs");
  const lines = [...excluded].sort(([a], [b]) => (a < b ? -1 : 1)).map(([h, stands]) => `${stands} ${REPLACE}${h}\n`);
  await writeFile(`${file}.new`, `# pack-refs with: peeled fully-peeled sorted \n${tip} ${ARCHIVE_TIP}\n${lines.join("")}`);
  await rename(`${file}.new`, file);
}

/** The archive's refs as they are: null when there is none, or not one of ours. */
export async function refsOf(archive: string): Promise<{ tip: string; excluded: Map<string, string> } | null> {
  const text = await readFile(join(archive, "packed-refs"), "utf8").catch(() => null);
  if (text === null) return null;
  let tip: string | null = null;
  const excluded = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [hash, name] = line.split(" ");
    if (name === ARCHIVE_TIP) tip = hash;
    else if (name?.startsWith(REPLACE)) excluded.set(name.slice(REPLACE.length), hash);
  }
  return tip === null ? null : { tip, excluded };
}

/** The commit all that is in the archive comes from, whatever its refs say: null when that isn't known. */
export const reachOf = async (archive: string): Promise<string | null> => /^[0-9a-f]{40,64}$/.exec(await readFile(join(archive, REACH), "utf8").catch(() => ""))?.[0] ?? null;
async function writeReach(archive: string, tip: string): Promise<void> {
  const file = join(archive, REACH);
  await writeFile(`${file}.new`, tip);
  await rename(`${file}.new`, file);
}

/** Every content the archive holds, reachable or not. */
async function held(read: StartGit): Promise<Set<string>> {
  const blobs = new Set<string>();
  await linesOf(read(["--no-replace-objects", "cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objecttype) %(objectname)"]), "checking the archive", (l) => {
    if (l.startsWith("blob ")) blobs.add(l.slice(5));
  });
  return blobs;
}

/** Nothing left out may be there, nothing else may be missing, and nothing may have come that wasn't asked for: else the archive is not used. `had`: what was there before. */
function check(there: ReadonlySet<string>, wanted: ReadonlyMap<string, boolean>, excluded: Excluded, had: ReadonlySet<string>): void {
  const standing = new Set<string>();
  for (const [h, stands] of excluded) {
    if (there.has(h)) throw new ArchiveFailure("a content left out is in the archive");
    if (!there.has(stands)) throw new ArchiveFailure("a placeholder is missing");
    standing.add(stands);
  }
  for (const [h, kept] of wanted) if (kept ? !there.has(h) : !there.has(h) && !excluded.has(h)) throw new ArchiveFailure("a content is missing from the archive");
  for (const h of there) if (wanted.get(h) !== true && !standing.has(h) && !had.has(h)) throw new ArchiveFailure("a content nobody asked for is in the archive");
}

/** The commit graph lets git walk a long history fast; only read with --no-replace-objects (git leaves it aside where there are replacements). */
async function writeGraph(read: StartGit, split: boolean): Promise<void> {
  const graph = read(["--no-replace-objects", "commit-graph", "write", "--reachable", "--changed-paths", "--no-progress", ...(split ? ["--split"] : [])]);
  out(graph).resume();
  await ended(graph, "writing the commit graph");
}

export type ArchiveGit = { full: StartGit; read: StartGit };

/** A new archive in `archive` (not there yet) of everything up to `tip`, a commit's own hash: a branch may move meanwhile. */
export async function buildArchive(git: ArchiveGit, archive: string, tip: string, denied: Denied): Promise<{ kept: number; excluded: number }> {
  const init = git.full(["init", "--bare", "--quiet", "--ref-format=files", `--object-format=${tip.length === 64 ? "sha256" : "sha1"}`, "--template=", "--", archive]);
  out(init).resume();
  await ended(init, "making the archive");
  await writeFile(join(archive, "HEAD"), `ref: ${ARCHIVE_TIP}\n`);
  await writeReach(archive, tip);
  const config = await readFile(join(archive, "config"), "utf8");
  // As many characters of a hash everywhere: git's own count depends on how many objects there are.
  await writeFile(join(archive, "config"), `${config.trimEnd()}\n[core]\n\tabbrev = ${ABBREV}\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n`);
  const contents = await contentsOf(git.full, [tip], denied);
  const kept = [...contents].flatMap(([h, may]) => (may ? [h] : []));
  await pack(git.full, archive, [tip], kept);
  const excluded = await writePlaceholders(git.read, [...contents].flatMap(([h, may]) => (may ? [] : [h])));
  await writeRefs(archive, tip, excluded);
  await writeGraph(git.read, false);
  check(await held(git.read), contents, excluded, new Set());
  return { kept: kept.length, excluded: excluded.size };
}

/** An archive brought to `tip`, with the rules it was made with; it fails, nothing touched, unless its last update was finished and all it has comes from `tip`'s own history (it doesn't on a branch written again). A content left out until now that came to a path that may be read is there from now on. */
export async function updateArchive(git: ArchiveGit, archive: string, tip: string, denied: Denied): Promise<{ kept: number; excluded: number }> {
  const before = await refsOf(archive);
  // Cut off half way, what is there can't be told from what should be.
  if (!before || (await reachOf(archive)) !== before.tip) throw new ArchiveFailure("not an archive, or its last update was cut off");
  if (before.tip === tip) return { kept: 0, excluded: before.excluded.size };
  const within = git.full(["merge-base", "--is-ancestor", before.tip, tip]);
  out(within).resume();
  await ended(within, "its branch was written again");
  const range = [tip, `^${before.tip}`];
  const contents = await contentsOf(git.full, range, denied);
  const had = await held(git.read);
  await writeReach(archive, tip);
  const kept = [...contents].flatMap(([h, may]) => (may && !had.has(h) ? [h] : []));
  const excluded = new Map(before.excluded);
  for (const h of kept) excluded.delete(h);
  const fresh = [...contents].flatMap(([h, may]) => (!may && !had.has(h) && !excluded.has(h) ? [h] : []));
  await pack(git.full, archive, range, kept);
  for (const [h, stands] of await writePlaceholders(git.read, fresh)) excluded.set(h, stands);
  check(await held(git.read), contents, excluded, had);
  await writeRefs(archive, tip, excluded);
  await writeGraph(git.read, true);
  return { kept: kept.length, excluded: excluded.size };
}

export const packsOf = async (archive: string): Promise<number> => (await readdir(join(archive, "objects/pack")).catch(() => [] as string[])).filter((n) => n.endsWith(".pack")).length;
