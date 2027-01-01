// The copies of the repositories people may read (docs/work/reference-code.md), on the runner's volume:
//   code/<identity>/repo.git                 the branch's whole history (git.ts fetchHistory): only to fetch, never read
//   code/<identity>/archive/<rules>-…        the same history less the contents never read (archive.ts): what people read
//   code/<identity>/files/<commit>-<rules>/  its files at a commit, less the paths never read, in UTF-8
//   code/<identity>/used/<commit>            when that commit was last read (its mtime)
//   code/<identity>/state.json               what is ready to read, and how the last look went
// The server says which repositories there are and which it can reach now; the runner looks at each one's
// branch and makes a new copy only when it moved (or what is left out changed: then from the history
// here, asking the host nothing). A copy is made aside and renamed and state.json is written last, so
// half a copy is never read; what is ready stays readable while the next is made and whatever goes wrong.
// Earlier commits are kept a day after they were last read: a conversation goes on with the version it
// began with. One a branch written again left behind has an archive of its own, of what it had: the new
// one's has nothing the branch dropped. One writer at a time per repository; whoever reads never waits
// for it, and what they read is not deleted under them. The runner holds no key: each look brings the
// ones it needs.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { keyedLock } from "../../lib/locks";
import { LruCache } from "../../lib/lruCache";
import { rulesIdOf, sourceKeyOf } from "../tools";
import { ARCHIVE_VERSION, buildArchive, eachField, PACKS_MAX, packsOf, reachOf, refsOf, updateArchive } from "./archive";
import { words } from "./causes";
import { deniedBy, GitFailure, sweepGit, type Git } from "./git";
import { CORES, givesWay, placesOn } from "./machine";
import type { CopyState, ReadSource, RunnerSourceRead, SyncAnswer, SyncError, SyncRepo, SyncRequest } from "./protocol";
import { ReadingStopped, type Located } from "./readings";
import { keepNotUtf8, notUtf8In, toUtf8, type NotUtf8 } from "./utf8";

/** Looks at one repository are at least this far apart, however often the server asks. */
const LOOK_MS = 90_000;
const BACKOFF_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** One past what it may take is fetched again to see only so often. */
const TOO_BIG_MS = 24 * 3_600_000;
export const KEEP_MS = 24 * 3_600_000;
export const FIRST_FETCH_MS = 30 * 60_000;
/** A reading is written down at most this often. */
const USED_EVERY_MS = 5 * 60_000;
const TIDY_EVERY_MS = 10 * 60_000;
/** While a fetch goes on, how often the space it takes is looked at. */
const WATCH_MS = 2_000;
/** Looks in a row its history here could not be used, before it is made anew. */
const BROKEN_MAX = 2;
/** Files a copy may have. */
const FILES_MAX = 500_000;
const GIT_MS = 60_000;
const GB = 1024 ** 3;

type Version = { branch: string; committedAt: string };
/** `own`: the archive of one that is no longer in the history of the one ready, null when it is still to be made; without it, it is read from the one ready's. */
type Kept = Version & { own?: string | null };
type Ready = Version & { commit: string; rulesId: string; archive: string };
type Stored = {
  print: string;
  ready: Ready | null;
  /** The commits that may be read, the one ready among them */
  versions: Record<string, Kept>;
  checkedAt: number | null;
  error: SyncError | null;
  failures: number;
  nextTryAt: number;
  broken: number;
  otherTip: string | null;
  accepted: string | null;
  /** When it was closed to everyone: nothing more is read of it, and a day later it goes */
  closedAt: number | null;
  /** Rules it was read by before, the last ones: a request that still brings them changes nothing */
  past: readonly string[];
};
const PAST_MAX = 50;
const NEW: Stored = { print: "", ready: null, versions: {}, checkedAt: null, error: null, failures: 0, nextTryAt: 0, broken: 0, otherTip: null, accepted: null, closedAt: null, past: [] };

export type LibraryOptions = {
  root: string;
  git: Pick<Git, "tip" | "fetchHistory" | "take" | "filesOf" | "readHistory" | "started">;
  /** All the copies together, histories included */
  maxBytes: number;
  /** One repository at its worst: the copies it has and the ones being made */
  maxRepoBytes?: number;
  /** Always left free on the disk */
  reserveBytes?: number;
  now?: () => number;
  /** The space some folders take (tests: their own); else `du` */
  sizeOf?: (dir: string) => Promise<number>;
  /** What is free on the disk (tests: their own) */
  freeBytes?: () => Promise<number>;
  /** Calls `look` now and then until told to stop (tests: when they say) */
  watch?: (look: () => void) => () => void;
  /** Told when a look at a repository is over (tests wait on it) */
  onLooked?: (id: number) => void;
};

/** What one reading reads: nothing else of the repository is given to a tool. */
export type Place = {
  source: ReadSource;
  at: RunnerSourceRead;
  /** The files at that commit, in UTF-8 */
  files: string;
  /** The history, a bare repository without the contents never read (archive.ts) */
  archive: string;
  /** The files that aren't in UTF-8 in the repository; undefined: not known of this copy */
  notUtf8: () => Promise<NotUtf8 | undefined>;
  /** Whether a path (its segments) is kept from whoever reads */
  denied: (parts: readonly string[]) => boolean;
  git: Pick<Git, "readHistory" | "started">;
};

const du = (dir: string): Promise<number> =>
  new Promise((resolve) => void givesWay(execFile("du", ["-sk", "--", dir], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (_err, out) => resolve(Number(/^(\d+)/.exec(String(out))?.[1] ?? 0) * 1024))));

const every = (look: () => void): (() => void) => {
  const timer = setInterval(look, WATCH_MS);
  return () => clearInterval(timer);
};

const FOLDER = /^\d+\.\d+\.[0-9a-f]{12}$/;
const COPY = /^[0-9a-f]{40,64}-[0-9a-f]{12}$/;
const folderOf = (r: { id: number; url: string; sourceVersion?: number }): string => sourceKeyOf({ id: r.id, url: r.url, sourceVersion: r.sourceVersion ?? 1 });

export function createLibrary(o: LibraryOptions) {
  const now = o.now ?? Date.now;
  const sizeOf = o.sizeOf ?? du;
  const code = join(o.root, "code");
  const freeBytes = o.freeBytes ?? (async () => statfs(existsSync(code) ? code : o.root).then((s) => s.bavail * s.bsize));
  const maxRepoBytes = o.maxRepoBytes ?? 8 * GB;
  const reserveBytes = o.reserveBytes ?? 10 * GB;

  const states = new Map<string, Stored>();
  /** One writer per repository: a look, making room, deleting. Whoever reads never takes it. */
  const writers = new Map<string, Promise<unknown>>();
  const alone = keyedLock<string>(writers);
  const writing = keyedLock<string>();
  /** Copies and archives being read now, by their path; the ones on their way out */
  const readers = new Map<string, number>();
  const going = new Set<string>();
  /** Archives brought past the version ready by a copy that then failed: they may hold what that version left out, so nothing is read of them */
  const ahead = new Set<string>();
  /** When each commit was last read, and when that was last written down */
  const readAt = new Map<string, number>();
  const noted = new Map<string, number>();
  /** Earlier commits whose files could not be made again, and when */
  const lost = new Map<string, number>();
  /** Space that work under way will take */
  const promised = new Map<string, number>();
  const work = new Set<Promise<void>>();
  const underway = new Set<string>();
  const inTurn = createSlots(placesOn(CORES).fetches);
  /** Which files of a copy aren't in UTF-8 in the repository: of the copies read lately, and as many paths of them all. */
  const notUtf8 = new LruCache<string, NotUtf8>({ maxEntries: 200, maxSize: 200_000, sizeOf: (n) => 1 + n.windows.size + n.other.size });
  /** Archives are made one at a time: each reads a whole history. */
  const building = createSlots(1);
  let used = 0;
  let measured = false;
  let full = false;
  let tidiedAt = Number.NEGATIVE_INFINITY;
  let tidying: Promise<void> | null = null;
  let tidyAgain = false;
  /** Being written when their turn to be tidied came: done once that is over */
  const passedOver = new Set<string>();
  let stopped = false;

  const dirOf = (folder: string) => join(code, folder);
  const historyOf = (folder: string) => join(code, folder, "repo.git");
  const filesAt = (folder: string, commit: string, rules: string) => join(code, folder, "files", `${commit}-${rules}`);
  /** Which of its files were not in UTF-8 */
  const encodingsAt = (folder: string, commit: string, rules: string) => join(code, folder, "encodings", `${commit}-${rules}`);
  const archiveAt = (folder: string, name: string) => join(code, folder, "archive", name);
  const there = (path: string) => !going.has(path) && !ahead.has(path) && existsSync(path);
  /** With no copy under way, an archive that goes further than the version ready is set aside: it is made again from the history here. */
  async function setAside(folder: string, ready: Ready | null): Promise<void> {
    if (!ready) return;
    const path = archiveAt(folder, ready.archive);
    if (existsSync(path) && (await reachOf(path)) !== ready.commit) ahead.add(path);
  }
  /** One an older version of this program made is as if it weren't there: it is made again. */
  const ofNow = (r: Ready) => r.archive.startsWith(`${r.rulesId}-${ARCHIVE_VERSION}-`);
  const archiveOf = (r: Ready, v: Kept): string | null => (v.own === undefined ? r.archive : v.own);
  const whole = (folder: string, r: Ready) => ofNow(r) && there(filesAt(folder, r.commit, r.rulesId)) && there(archiveAt(folder, r.archive));

  /** Work that goes on by itself: `settled` waits for it. */
  function goOn(what: string, fn: () => Promise<void>): void {
    const job = fn()
      .catch((e: unknown) => void (stopped || console.warn(`[ai-runner] ${what}: ${words(e)}`)))
      .finally(() => work.delete(job));
    work.add(job);
  }

  // --- what is known of a repository
  async function stateOf(folder: string): Promise<Stored> {
    const known = states.get(folder);
    if (known) return known;
    let s = NEW;
    try {
      s = { ...NEW, ...(JSON.parse(await readFile(join(dirOf(folder), "state.json"), "utf8")) as Partial<Stored>) };
      // The limit may be another since the runner started again.
      if (s.error === "tooBig") s = { ...s, nextTryAt: 0 };
      // Stopped in the middle of a copy.
      await setAside(folder, s.ready);
    } catch {
      // None yet, or cut off: looked at anew.
    }
    const meanwhile = states.get(folder);
    if (meanwhile) return meanwhile;
    states.set(folder, s);
    return s;
  }
  async function save(folder: string, change: Partial<Stored>): Promise<Stored> {
    const s = { ...(await stateOf(folder)), ...change };
    states.set(folder, s);
    await writing(folder, async () => {
      const file = join(dirOf(folder), "state.json");
      await writeFile(`${file}.part`, JSON.stringify(states.get(folder) ?? s));
      await rename(`${file}.part`, file);
    });
    return s;
  }

  const folders = async (): Promise<string[]> => (await readdir(code).catch(() => [] as string[])).filter((n) => FOLDER.test(n));
  const copiesOf = async (folder: string): Promise<{ commit: string; rules: string }[]> => (await readdir(join(dirOf(folder), "files")).catch(() => [] as string[])).filter((n) => COPY.test(n)).map((n) => ({ commit: n.split("-")[0], rules: n.split("-")[1] }));

  // --- who reads what
  const readKey = (folder: string, commit: string) => `${folder}/${commit}`;
  /** That a commit was read. It can't fail a reading: at worst the commit goes sooner. */
  function noteRead(folder: string, commit: string): void {
    const key = readKey(folder, commit);
    const at = now();
    readAt.set(key, at);
    if (at - (noted.get(key) ?? 0) < USED_EVERY_MS) return;
    noted.set(key, at);
    goOn("a reading not written down", async () => {
      const file = join(dirOf(folder), "used", commit);
      await mkdir(join(dirOf(folder), "used"), { recursive: true });
      await writeFile(file, "");
      await utimes(file, at / 1000, at / 1000);
    });
  }
  /** When a commit was last read, null for never: only a reading counts, not its being made. */
  async function lastRead(folder: string, commit: string): Promise<number | null> {
    const onDisk = await stat(join(dirOf(folder), "used", commit)).then((s) => s.mtimeMs, () => null);
    const here = readAt.get(readKey(folder, commit)) ?? null;
    return onDisk === null ? here : Math.max(onDisk, here ?? 0);
  }
  function hold(paths: readonly string[]): () => void {
    for (const p of paths) readers.set(p, (readers.get(p) ?? 0) + 1);
    return () => {
      for (const p of paths) {
        const left = (readers.get(p) ?? 1) - 1;
        if (left > 0) readers.set(p, left);
        else readers.delete(p);
      }
    };
  }
  const readNow = (folder: string) => [...readers.keys()].some((p) => p.startsWith(dirOf(folder) + "/"));

  // --- deleting
  /** Out of sight at once, then deleted. Not while it is read: false. */
  async function discard(path: string): Promise<boolean> {
    if (readers.has(path)) return false;
    going.add(path);
    const gone = join(code, `.gone-${randomBytes(8).toString("hex")}`);
    try {
      await rename(path, gone);
    } catch {
      return false;
    } finally {
      going.delete(path);
    }
    ahead.delete(path);
    await rm(gone, { recursive: true, force: true });
    return true;
  }
  async function discardFiles(folder: string, c: { commit: string; rules: string }): Promise<void> {
    if (await discard(filesAt(folder, c.commit, c.rules))) await rm(encodingsAt(folder, c.commit, c.rules), { force: true });
  }
  /** A repository closed to everyone, with all it has here. */
  async function forget(folder: string): Promise<void> {
    if (readNow(folder) || (await stateOf(folder)).closedAt === null || !(await discard(dirOf(folder)))) return;
    states.delete(folder);
    for (const known of [readAt, noted, lost]) for (const key of known.keys()) if (key.startsWith(`${folder}/`)) known.delete(key);
  }
  /** What a repository no longer needs: commits replaced and never read, or not read for a day; copies by other rules; archives replaced. */
  async function tidyOne(folder: string): Promise<void> {
    const s = await stateOf(folder);
    if (s.closedAt !== null) {
      if (now() - s.closedAt >= KEEP_MS) await forget(folder);
      return;
    }
    if (!s.ready) return;
    const { ready } = s;
    const kept: Record<string, Kept> = {};
    for (const [commit, v] of Object.entries(s.versions)) {
      const at = commit === ready.commit ? now() : await lastRead(folder, commit);
      if ((at !== null && now() - at <= KEEP_MS) || readers.has(filesAt(folder, commit, ready.rulesId)) || (readAt.get(readKey(folder, commit)) ?? 0) > now() - KEEP_MS) kept[commit] = v;
    }
    if (Object.keys(kept).length < Object.keys(s.versions).length) {
      await save(folder, { versions: kept });
      if (existsSync(historyOf(folder))) await o.git.take(historyOf(folder), null, Object.keys(kept));
      for (const commit of await readdir(join(dirOf(folder), "used")).catch(() => [] as string[])) if (!Object.hasOwn(kept, commit)) await rm(join(dirOf(folder), "used", commit), { force: true });
    }
    for (const c of await copiesOf(folder)) if (c.rules !== ready.rulesId || !Object.hasOwn(kept, c.commit)) await discardFiles(folder, c);
    const archives = new Set([ready.archive, ...Object.values(kept).map((v) => archiveOf(ready, v))]);
    for (const name of await readdir(join(dirOf(folder), "archive")).catch(() => [] as string[])) if (!archives.has(name)) await discard(archiveAt(folder, name));
  }
  /**
   * Room made until there is enough: first the repositories closed to everyone, then the files of earlier
   * commits, and the archives only they have, the longest unread first (they can be made again from the
   * history: `restore`). One being written is passed over; `inside`: the one whoever asks is already the
   * writer of; `among`: where from.
   */
  async function squeeze(enough: () => Promise<boolean>, inside: string | null, among: () => Promise<string[]> = folders): Promise<boolean> {
    if (await enough()) return true;
    const spare: { folder: string; commit: string | null; at: number }[] = [];
    for (const folder of await among()) {
      const s = await stateOf(folder);
      if (s.closedAt !== null) spare.push({ folder, commit: null, at: Number.NEGATIVE_INFINITY });
      else {
        const commits = new Set([...(await copiesOf(folder)).map((c) => c.commit), ...Object.keys(s.versions).filter((c) => s.versions[c].own)]);
        for (const commit of commits) if (commit !== s.ready?.commit) spare.push({ folder, commit, at: (await lastRead(folder, commit)) ?? 0 });
      }
    }
    spare.sort((a, b) => a.at - b.at);
    for (const x of spare) {
      const drop = async () => {
        if (x.commit === null) return forget(x.folder);
        // It may have come back into use since the list was made.
        const s = await stateOf(x.folder);
        if (x.commit === s.ready?.commit) return;
        for (const c of await copiesOf(x.folder)) if (c.commit === x.commit) await discardFiles(x.folder, c);
        const own = Object.hasOwn(s.versions, x.commit) ? s.versions[x.commit].own : null;
        if (own) await discard(archiveAt(x.folder, own));
      };
      if (x.folder === inside) await drop();
      else if (writers.has(x.folder)) continue;
      else await alone(x.folder, drop);
      if (await enough()) return true;
    }
    return false;
  }
  async function measure(): Promise<void> {
    used = existsSync(code) ? await sizeOf(code) : 0;
    measured = true;
  }
  /** What is no longer needed goes; past the space there is, what can be made again too. */
  function tidy(): void {
    if (tidying) return void (tidyAgain = true);
    goOn("tidying", () => {
      tidying = (async () => {
        do {
          tidyAgain = false;
          tidiedAt = now();
          for (const folder of await folders()) {
            if (writers.has(folder)) {
              passedOver.add(folder);
              continue;
            }
            passedOver.delete(folder);
            await alone(folder, () => tidyOne(folder)).catch((e: unknown) => console.warn(`[ai-runner] tidying ${folder}: ${words(e)}`));
          }
          await squeeze(async () => (await measure(), used <= o.maxBytes), null);
          full = used > o.maxBytes;
        } while (tidyAgain && !stopped);
      })().finally(() => (tidying = null));
      return tidying;
    });
  }

  // --- space
  const othersNeed = (folder: string) => [...promised].reduce((n, [f, bytes]) => (f === folder ? n : n + bytes), 0);
  /** Room for `need` more bytes, at the worst moment of the work: made if it can be, else why not. `first`: nothing of it is readable yet. */
  async function room(folder: string, need: number, first: boolean): Promise<void> {
    if (!(await squeeze(async () => (await sizeOf(dirOf(folder))) + need <= maxRepoBytes, folder, async () => [folder]))) throw new NoRoom("tooBig");
    let why: NoRoom["why"] = "lowDisk";
    const fits = async (): Promise<boolean> => {
      const more = othersNeed(folder) + need;
      why = "lowDisk";
      if ((await freeBytes()) - more < reserveBytes) return false;
      why = "full";
      // The ones already here go on being followed.
      return !first || (await sizeOf(code)) + more <= o.maxBytes;
    };
    if (!(await squeeze(fits, folder))) throw new NoRoom(why);
  }
  /** The files of a commit as they will be on the disk. */
  async function sizeAt(history: string, commit: string, denied: (path: string) => boolean): Promise<number> {
    let bytes = 0;
    let count = 0;
    await eachField(o.git.started(history, ["ls-tree", "-r", "-l", "-z", commit]), "measuring a commit", (field) => {
      const m = /^\d+ blob [0-9a-f]+ +(\d+)\t/.exec(field);
      if (!m || denied(field.slice(m[0].length))) return;
      count++;
      bytes += Math.ceil(Number(m[1]) / 4_096) * 4_096;
    });
    if (count > FILES_MAX) throw new NoRoom("tooBig");
    return bytes;
  }
  /** The branch's tip brought into `history`, stopped as soon as it takes more than it may. */
  async function fetched(repo: SyncRepo, folder: string, history: string, branch: string, first: boolean): Promise<string> {
    const abort = new AbortController();
    const [mine, before, all] = [await sizeOf(dirOf(folder)), existsSync(history) ? await sizeOf(history) : 0, first ? await sizeOf(code) : 0];
    let looking = false;
    const look = async () => {
      if (looking || abort.signal.aborted) return;
      looking = true;
      try {
        const grown = (await sizeOf(history)) - before;
        if ((await freeBytes()) - othersNeed(folder) < reserveBytes) abort.abort(new NoRoom("lowDisk"));
        else if (mine + grown > maxRepoBytes) abort.abort(new NoRoom("tooBig"));
        else if (first && all + grown + othersNeed(folder) > o.maxBytes) abort.abort(new NoRoom("full"));
      } finally {
        looking = false;
      }
    };
    const over = (o.watch ?? every)(() => void look().catch(() => undefined));
    try {
      return await o.git.fetchHistory(repo, history, branch, FIRST_FETCH_MS, abort.signal);
    } catch (e) {
      await sweepGit(history);
      throw e;
    } finally {
      over();
    }
  }

  // --- making a copy
  const has = (history: string, commit: string) => o.git.readHistory(history, ["cat-file", "-e", `${commit}^{commit}`], GIT_MS).then(() => true, () => false);
  /** Whether a commit is in the history of another. */
  const within = (history: string, commit: string, tip: string) => o.git.readHistory(history, ["merge-base", "--is-ancestor", commit, tip], GIT_MS).then(() => true, () => false);

  async function makeFiles(folder: string, commit: string, deny: readonly string[], rules: string): Promise<void> {
    const part = join(code, `.part-${folder}-files`);
    await rm(part, { recursive: true, force: true });
    try {
      await o.git.filesOf(historyOf(folder), commit, part, deny);
      const were = await toUtf8(part);
      await mkdir(join(dirOf(folder), "encodings"), { recursive: true });
      await keepNotUtf8(encodingsAt(folder, commit, rules), were);
      await rename(part, filesAt(folder, commit, rules));
    } finally {
      await rm(part, { recursive: true, force: true });
    }
  }

  async function makeArchive(folder: string, commit: string, denied: (path: string) => boolean, rules: string): Promise<string> {
    const part = join(code, `.part-${folder}-archive`);
    await rm(part, { recursive: true, force: true });
    try {
      await buildArchive({ full: (a) => o.git.started(historyOf(folder), a), read: (a) => o.git.started(part, a) }, part, commit, denied);
      const name = `${rules}-${ARCHIVE_VERSION}-${randomBytes(4).toString("hex")}`;
      await mkdir(join(dirOf(folder), "archive"), { recursive: true });
      await rename(part, archiveAt(folder, name));
      return name;
    } finally {
      await rm(part, { recursive: true, force: true });
    }
  }

  /** A commit of the history here made ready by these rules: archive and files, then state.json. `grown`: how much the history just grew. */
  async function publish(folder: string, at: { branch: string; commit: string; deny: readonly string[] }, grown: number): Promise<Stored> {
    const s = await stateOf(folder);
    const history = historyOf(folder);
    const rules = rulesIdOf(at.deny);
    const denied = deniedBy(at.deny);
    const committedAt = (await o.git.readHistory(history, ["show", "-s", "--format=%cI", at.commit], GIT_MS)).trim();
    const files = filesAt(folder, at.commit, rules);
    let archive = s.ready?.rulesId === rules ? s.ready.archive : null;
    // One made by an older version of this program, in too many pieces or gone is made again beside it.
    if (archive !== null) {
      const path = archiveAt(folder, archive);
      if (!archive.startsWith(`${rules}-${ARCHIVE_VERSION}-`) || !there(path) || (await refsOf(path)) === null || (await packsOf(path)) > PACKS_MAX) archive = null;
      // Nobody begins to read it any more: its space goes to the one that takes its place.
      if (ahead.has(path)) await discard(path);
    }
    let forFiles = there(files) ? 0 : await sizeAt(history, at.commit, denied);
    let made = false;
    const asks = async (forArchive: number) => {
      await room(folder, forFiles + forArchive, s.ready === null);
      promised.set(folder, forFiles + forArchive);
    };
    try {
      await asks(archive === null ? await sizeOf(history) : grown);
      // The files first: from when the archive in use goes on to this commit, little is left that can fail.
      if (!there(files)) {
        await makeFiles(folder, at.commit, at.deny, rules);
        made = true;
      }
      forFiles = 0;
      if (archive !== null) {
        const path = archiveAt(folder, archive);
        try {
          await updateArchive({ full: (a) => o.git.started(history, a), read: (a) => o.git.started(path, a) }, path, at.commit, denied);
        } catch (e) {
          if (stopped) throw e;
          console.warn(`[ai-runner] ${folder}: its archive is made again: ${words(e)}`);
          archive = null;
          await asks(await sizeOf(history));
        }
      }
      if (archive === null) {
        archive = await building(() => makeArchive(folder, at.commit, denied, rules));
      }
      const versions: Record<string, Kept> = { [at.commit]: { branch: at.branch, committedAt } };
      for (const [commit, { own, ...v }] of Object.entries(s.versions)) {
        if (commit === at.commit || !(await has(history, commit))) continue;
        if (await within(history, commit, at.commit)) versions[commit] = v;
        else {
          // Left behind: the archive it had, if that has its history and no more; else it is made when it is read (restore).
          const its = commit === s.ready?.commit ? s.ready.archive : (own ?? "");
          const good = its !== archive && its.startsWith(`${rules}-${ARCHIVE_VERSION}-`) && there(archiveAt(folder, its)) && (await reachOf(archiveAt(folder, its))) === commit;
          versions[commit] = { ...v, own: good ? its : null };
        }
      }
      await o.git.take(history, at.commit, Object.keys(versions));
      const past = s.ready && s.ready.rulesId !== rules ? [...new Set([...s.past, s.ready.rulesId])].filter((id) => id !== rules).slice(-PAST_MAX) : s.past;
      return await save(folder, { past, ready: { branch: at.branch, commit: at.commit, committedAt, rulesId: rules, archive }, versions });
    } catch (e) {
      await setAside(folder, s.ready);
      // Files of a commit nobody was told of.
      if (made) await discardFiles(folder, { commit: at.commit, rules });
      throw e;
    } finally {
      promised.delete(folder);
    }
  }

  /** What is ready made again from the history here, by these rules: no network, no key. */
  async function fromDisk(folder: string, deny: readonly string[]): Promise<Stored> {
    const s = await stateOf(folder);
    if (!s.ready || (s.ready.rulesId === rulesIdOf(deny) && whole(folder, s.ready))) return s;
    return publish(folder, { branch: s.ready.branch, commit: s.ready.commit, deny }, 0);
  }
  function remake(folder: string, deny: readonly string[]): void {
    if (underway.has(folder)) return;
    underway.add(folder);
    goOn(`${folder}: not made again by its rules`, () =>
      alone(folder, async () => {
        try {
          await fromDisk(folder, deny);
          passedOver.add(folder);
        } catch (e) {
          await save(folder, { nextTryAt: now() + BACKOFF_MS });
          throw e;
        }
      }).finally(() => {
        underway.delete(folder);
        if (passedOver.has(folder)) tidy();
      }),
    );
  }
  /** What an earlier commit is read from, its files or an archive of its own, dropped to make room or never made: made for the conversation that still reads it. */
  function restore(folder: string, commit: string, deny: readonly string[]): void {
    const key = readKey(folder, commit);
    if (underway.has(key)) return;
    underway.add(key);
    goOn(`${key}: not made again`, () =>
      alone(folder, async () => {
        const rules = rulesIdOf(deny);
        const denied = deniedBy(deny);
        const { ready, versions } = await stateOf(folder);
        // Gone, or by other rules since it was asked.
        if (ready?.rulesId !== rules || !Object.hasOwn(versions, commit)) return;
        const files = filesAt(folder, commit, rules);
        const version = versions[commit];
        const noFiles = !there(files);
        const noArchive = version.own !== undefined && (version.own === null || !there(archiveAt(folder, version.own)));
        if (!noFiles && !noArchive) return;
        // What it still has isn't what makes room for the rest.
        const release = hold([files, ...(version.own ? [archiveAt(folder, version.own)] : [])]);
        try {
          const need = (noFiles ? await sizeAt(historyOf(folder), commit, denied) : 0) + (noArchive ? await sizeOf(historyOf(folder)) : 0);
          await room(folder, need, false);
          promised.set(folder, need);
          if (noFiles) await makeFiles(folder, commit, deny, rules);
          if (noArchive) {
            const own = await building(() => makeArchive(folder, commit, denied, rules));
            await save(folder, { versions: { ...versions, [commit]: { ...version, own } } });
          }
          lost.delete(key);
        } catch (e) {
          lost.set(key, now());
          throw e;
        } finally {
          release();
          promised.delete(folder);
        }
      }).finally(() => underway.delete(key)),
    );
  }

  // --- looking at a repository
  /** Whether what was fetched is still the project the copy ready is of. */
  async function sameProject(history: string, ready: string, tip: string, accepted: string | null): Promise<boolean> {
    if ((await has(history, ready)) && (await o.git.readHistory(history, ["merge-base", ready, tip], GIT_MS).then((out) => out.trim() !== "", () => false))) return true;
    if (accepted === null) return false;
    return accepted === tip || within(history, accepted, tip);
  }

  async function look(repo: SyncRepo, folder: string): Promise<void> {
    if (stopped) return;
    const before = await stateOf(folder);
    const first = before.ready === null;
    const accepted = repo.acceptedCommit ?? null;
    const history = historyOf(folder);
    const rules = rulesIdOf(repo.deny);
    let asking: "host" | "fetch" | "here" = "host";
    let changed = false;
    try {
      await mkdir(join(dirOf(folder), "files"), { recursive: true });
      let s = before;
      if (s.ready && (s.ready.rulesId !== rules || !whole(folder, s.ready))) {
        try {
          s = await fromDisk(folder, repo.deny);
          changed = true;
        } catch (e) {
          if (e instanceof NoRoom || stopped) throw e;
          console.warn(`[ai-runner] repository ${repo.id}: not made again from its history here: ${words(e)}`);
        }
      }
      const tip = await o.git.tip(repo);
      if (!s.ready || s.ready.commit !== tip.commit || s.ready.branch !== tip.branch || s.ready.rulesId !== rules || !whole(folder, s.ready)) {
        // Asked already, and nobody said it is the same project: nothing to fetch.
        if (s.otherTip === tip.commit && s.accepted === accepted) throw new OtherHistory(tip.commit);
        const anew = s.broken >= BROKEN_MAX && existsSync(history);
        const into = anew ? `${history}.new` : history;
        await rm(`${history}.new`, { recursive: true, force: true });
        const size = existsSync(history) ? await sizeOf(history) : 0;
        await room(folder, anew ? size : 0, first);
        asking = "fetch";
        const commit = await fetched(repo, folder, into, tip.branch, first);
        asking = "here";
        if (s.ready && !(await sameProject(into, s.ready.commit, commit, accepted))) {
          if (anew) await rm(into, { recursive: true, force: true });
          else await o.git.take(history, null, Object.keys(s.versions));
          throw new OtherHistory(commit);
        }
        if (anew) {
          await discard(history);
          await rename(into, history);
        }
        await publish(folder, { branch: tip.branch, commit, deny: repo.deny }, Math.max(0, (await sizeOf(history)) - size));
        changed = true;
      }
      await save(folder, { print: repo.print, checkedAt: now(), error: null, failures: 0, nextTryAt: 0, broken: 0, otherTip: null, accepted });
    } catch (e) {
      // Cut off by the runner's stop: nothing was wrong with it.
      if (stopped) return;
      const code = e instanceof GitFailure && asking !== "here" ? e.code : null;
      const error: SyncError = e instanceof NoRoom ? e.why : e instanceof OtherHistory ? "otherHistory" : code === null || (code === "git" && asking === "fetch") ? "failed" : code === "git" ? "repoUnreachable" : code;
      // For whoever runs the runner.
      console.warn(`[ai-runner] repository ${repo.id}: ${words(e)}`);
      const failures = (before.print === repo.print ? before.failures : 0) + 1;
      const wait = error === "tooBig" ? TOO_BIG_MS : Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (failures - 1));
      await mkdir(dirOf(folder), { recursive: true });
      await rm(`${history}.new`, { recursive: true, force: true });
      // A history nobody can read anything of only takes the space that is missing.
      if (e instanceof NoRoom && first) await discard(history);
      // What was ready stays ready: made again from the history here when its archive went further than it.
      const { ready } = await stateOf(folder);
      if (ready && ready.rulesId === rules && !whole(folder, ready)) await fromDisk(folder, repo.deny).catch((x: unknown) => console.warn(`[ai-runner] repository ${repo.id}: not made again from its history here: ${words(x)}`));
      await save(folder, { print: repo.print, checkedAt: now(), error, failures, nextTryAt: now() + wait, broken: before.broken + (error === "failed" ? 1 : 0), otherTip: e instanceof OtherHistory ? e.tip : null, accepted });
    }
    if (changed) passedOver.add(folder);
  }

  /** Whether a repository is looked at now: its settings changed or it was asked for, else not too soon, and later after each failure. */
  function due(s: Stored, repo: SyncRepo, asked: boolean): boolean {
    if (asked || s.print !== repo.print || s.accepted !== (repo.acceptedCommit ?? null)) return true;
    // A host showing another key is not asked again until an administrator confirmed one (the print changes).
    if (s.error === "hostKey") return false;
    return s.error ? now() >= s.nextTryAt : s.checkedAt === null || now() - s.checkedAt >= LOOK_MS;
  }

  async function answer(): Promise<SyncAnswer> {
    if (!measured) await measure();
    const repos: CopyState[] = [];
    for (const folder of await folders()) {
      const s = await stateOf(folder);
      if (s.closedAt !== null) continue;
      const ready = s.ready && whole(folder, s.ready) ? { branch: s.ready.branch, commit: s.ready.commit, committedAt: s.ready.committedAt } : null;
      repos.push({ id: Number(folder.split(".")[0]), folder, print: s.print, busy: underway.has(folder), ready, checkedAt: s.checkedAt, error: s.error, otherTip: s.otherTip });
    }
    return { repos, usedBytes: used, maxBytes: o.maxBytes, full, freeBytes: await freeBytes().catch(() => null), reserveBytes };
  }
  /**
   * The server's word on the repositories: the ones no longer among `keep` are closed, and go a day
   * later (whatever could not be reached now is still among them, and stays); the ones in `repos` are
   * looked at when due. Answers at once with how each stands; the looking goes on.
   */
  async function sync(req: SyncRequest): Promise<SyncAnswer> {
    if (stopped) return answer();
    await mkdir(code, { recursive: true });
    const kept = new Map(req.keep.map((r) => [folderOf(r), r]));
    for (const folder of await folders()) {
      const s = await stateOf(folder);
      const open = kept.has(folder);
      if (open === (s.closedAt === null)) continue;
      await save(folder, { closedAt: open ? null : now() });
      if (!open) tidy();
    }
    for (const repo of req.repos) {
      const folder = folderOf(repo);
      if (underway.has(folder) || !kept.has(folder) || !due(await stateOf(folder), repo, req.now.includes(repo.id))) continue;
      underway.add(folder);
      goOn(`repository ${repo.id}`, () =>
        inTurn(() => alone(folder, () => look(repo, folder))).finally(() => {
          underway.delete(folder);
          if (!measured || passedOver.has(folder)) tidy();
          o.onLooked?.(repo.id);
        }),
      );
    }
    // One that can't be reached now, its rules changed all the same.
    for (const [folder, { deny }] of kept) {
      const { ready, nextTryAt } = await stateOf(folder);
      if (deny && ready && now() >= nextTryAt && (ready.rulesId !== rulesIdOf(deny) || !whole(folder, ready))) remake(folder, deny);
    }
    if (now() - tidiedAt >= TIDY_EVERY_MS) tidy();
    return answer();
  }

  // --- reading
  /** The version a reading takes: the one its conversation keeps, else the one ready. Only ever a copy made by the rules it brings. */
  async function locate(source: ReadSource): Promise<Located> {
    const folder = source.key;
    const { ready, versions, closedAt, past } = await stateOf(folder);
    const preparing: Located = { ok: false, why: "preparing" };
    if (!ready || closedAt !== null || rulesIdOf(source.deny) !== source.rulesId) return preparing;
    if (ready.rulesId !== source.rulesId || !whole(folder, ready)) {
      if (!past.includes(source.rulesId)) remake(folder, source.deny);
      return preparing;
    }
    const commit = source.pinnedCommit ?? ready.commit;
    const version = Object.hasOwn(versions, commit) ? versions[commit] : null;
    if (!version) return { ok: false, why: "commitGone" };
    noteRead(folder, commit);
    const archive = archiveOf(ready, version);
    if (!there(filesAt(folder, commit, ready.rulesId)) || archive === null || !there(archiveAt(folder, archive))) {
      if (now() - (lost.get(readKey(folder, commit)) ?? Number.NEGATIVE_INFINITY) < BACKOFF_MS) return { ok: false, why: "commitGone" };
      restore(folder, commit, source.deny);
      return preparing;
    }
    return { ok: true, archive, at: { key: folder, branch: version.branch, readCommit: commit, committedAt: version.committedAt, latestCommit: ready.commit, rulesId: ready.rulesId } };
  }

  /** `fn` over what was located, which stays there until it is over. It may have waited its turn a while: what is no longer there is said. */
  async function reads<T>(source: ReadSource, at: RunnerSourceRead, fn: (place: Place) => Promise<T>): Promise<T> {
    const { ready, versions, closedAt } = await stateOf(at.key);
    if (!ready || closedAt !== null || ready.rulesId !== at.rulesId) throw new ReadingStopped("preparing");
    const files = filesAt(at.key, at.readCommit, at.rulesId);
    if (!Object.hasOwn(versions, at.readCommit) || !there(files)) throw new ReadingStopped("commitGone");
    const name = archiveOf(ready, versions[at.readCommit]);
    // Left behind by a branch written again while this waited: asked again, one is made for it.
    if (name === null || !there(archiveAt(at.key, name))) throw new ReadingStopped("preparing");
    const archive = archiveAt(at.key, name);
    const release = hold([files, archive]);
    try {
      const denied = deniedBy(source.deny);
      return await fn({ source, at, files, archive, notUtf8: () => notUtf8.load(files, () => notUtf8In(encodingsAt(at.key, at.readCommit, at.rulesId))), denied: (parts) => denied(parts.join("/")), git: o.git });
    } finally {
      release();
    }
  }

  /** At start: what a stop left half made goes, and the locks git left, which would stop it for good. */
  async function clean(): Promise<void> {
    // Before 0.3.7 runs had their own full copies here: nothing reads or counts them now. Not waited for.
    goOn("removing old mirrors", () => rm(join(o.root, "mirrors"), { recursive: true, force: true }));
    for (const name of await readdir(code).catch(() => [] as string[])) {
      // Folders named before a repository had an identity: made again under it.
      if (/^\.(gone|part)-/.test(name) || /^\d+-[0-9a-f]{12}$/.test(name)) await rm(join(code, name), { recursive: true, force: true });
    }
    for (const folder of await folders()) {
      for (const left of ["repo.git.part", "repo.git.new", "state.json.part"]) await rm(join(dirOf(folder), left), { recursive: true, force: true });
      await sweepGit(historyOf(folder));
      for (const name of await readdir(join(dirOf(folder), "archive")).catch(() => [] as string[])) await sweepGit(archiveAt(folder, name));
    }
  }

  return {
    sync,
    state: answer,
    locate,
    reads,
    clean,
    /** Nothing new is begun, and what is cut off is not written down as a failure. */
    stop: () => void (stopped = true),
    settled: async () => {
      while (work.size > 0) await Promise.all(work);
    },
  };
}

export type Library = ReturnType<typeof createLibrary>;

class NoRoom extends Error {
  readonly why: Extract<SyncError, "full" | "lowDisk" | "tooBig">;
  constructor(why: NoRoom["why"]) {
    super({ full: "no space left for another repository", lowDisk: "the disk is nearly full", tooBig: "past what one repository may take" }[why]);
    this.why = why;
  }
}
class OtherHistory extends Error {
  readonly tip: string;
  constructor(tip: string) {
    super("its branch has nothing in common with the copy ready: another project at that address?");
    this.tip = tip;
  }
}

/** At most `n` at once, the others in the order they came. */
function createSlots(n: number) {
  let taken = 0;
  const line: (() => void)[] = [];
  return async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (taken >= n) await new Promise<void>((r) => line.push(r));
    else taken++;
    try {
      return await fn();
    } finally {
      const next = line.shift();
      if (next) next();
      else taken--;
    }
  };
}
