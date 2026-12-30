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
// began with. One writer at a time per repository; whoever reads never waits for it, and what they read
// is not deleted under them. The runner holds no key: each look brings the ones it needs.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { keyedLock } from "../../lib/locks";
import type { ReadVersion, RepoToolCall, ToolAnswer } from "../tools";
import { PART_CHARS, partOf, rulesIdOf, sourceKeyOf } from "../tools";
import { ARCHIVE_VERSION, buildArchive, eachField, PACKS_MAX, packsOf, refsOf, updateArchive } from "./archive";
import { find, grep, ls, read, ToolError } from "./files";
import { deniedPath, GitFailure, sweepGit, TIP, type Git } from "./git";
import { blame, diff, log, show, type History } from "./history";
import { CORES, givesWay, placesOn } from "./machine";
import type { CopyState, ReadSource, RunnerSourceRead, SyncAnswer, SyncError, SyncRepo, SyncRequest } from "./protocol";
import { ReadingStopped, type Located } from "./readings";
import { toUtf8 } from "./utf8";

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
/** Long answers held in memory, all together (chars). */
const LONG_CHARS = 16 * 1024 * 1024;
const GIT_MS = 60_000;
const GB = 1024 ** 3;

type Version = { branch: string; committedAt: string };
type Ready = Version & { commit: string; rulesId: string; archive: string };
type Stored = {
  print: string;
  ready: Ready | null;
  /** The commits that may be read, the one ready among them */
  versions: Record<string, Version>;
  checkedAt: number | null;
  error: SyncError | null;
  failures: number;
  nextTryAt: number;
  broken: number;
  otherTip: string | null;
  accepted: string | null;
  /** When it was closed to everyone: nothing more is read of it, and a day later it goes */
  closedAt: number | null;
};
const NEW: Stored = { print: "", ready: null, versions: {}, checkedAt: null, error: null, failures: 0, nextTryAt: 0, broken: 0, otherTip: null, accepted: null, closedAt: null };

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
  /** Repositories fetched at once */
  parallel?: number;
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
const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
  /** When each commit was last read, and when that was last written down */
  const readAt = new Map<string, number>();
  const noted = new Map<string, number>();
  /** Rules a repository was read by before: a request that still brings them changes nothing */
  const past = new Map<string, Set<string>>();
  /** Earlier commits whose files could not be made again, and when */
  const lost = new Map<string, number>();
  /** Space that work under way will take */
  const promised = new Map<string, number>();
  const work = new Set<Promise<void>>();
  const underway = new Set<string>();
  const inTurn = createSlots(o.parallel ?? placesOn(CORES).fetches);
  /** Archives are made one at a time: each reads a whole history. */
  const building = createSlots(1);
  const reading = createSlots(placesOn(CORES).short);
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
  const archiveAt = (folder: string, name: string) => join(code, folder, "archive", name);
  const there = (path: string) => !going.has(path) && existsSync(path);
  const whole = (folder: string, r: Ready) => there(filesAt(folder, r.commit, r.rulesId)) && there(archiveAt(folder, r.archive));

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
    await rm(gone, { recursive: true, force: true });
    return true;
  }
  /** A repository closed to everyone, with all it has here. */
  async function forget(folder: string): Promise<void> {
    if (readNow(folder) || (await stateOf(folder)).closedAt === null || !(await discard(dirOf(folder)))) return;
    states.delete(folder);
    past.delete(folder);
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
    const kept: Record<string, Version> = {};
    for (const [commit, v] of Object.entries(s.versions)) {
      const at = commit === ready.commit ? now() : await lastRead(folder, commit);
      if ((at !== null && now() - at <= KEEP_MS) || readers.has(filesAt(folder, commit, ready.rulesId)) || (readAt.get(readKey(folder, commit)) ?? 0) > now() - KEEP_MS) kept[commit] = v;
    }
    if (Object.keys(kept).length < Object.keys(s.versions).length) {
      await save(folder, { versions: kept });
      if (existsSync(historyOf(folder))) await o.git.take(historyOf(folder), null, Object.keys(kept));
      for (const commit of await readdir(join(dirOf(folder), "used")).catch(() => [] as string[])) if (!Object.hasOwn(kept, commit)) await rm(join(dirOf(folder), "used", commit), { force: true });
    }
    for (const c of await copiesOf(folder)) if (c.rules !== ready.rulesId || !Object.hasOwn(kept, c.commit)) await discard(filesAt(folder, c.commit, c.rules));
    for (const name of await readdir(join(dirOf(folder), "archive")).catch(() => [] as string[])) if (name !== ready.archive) await discard(archiveAt(folder, name));
  }
  /**
   * Room made until there is enough: first the repositories closed to everyone, then the files of earlier
   * commits, the longest unread first (they can be made again from the history: `restore`). One being
   * written is passed over; `inside`: the one whoever asks is already the writer of; `among`: where from.
   */
  async function squeeze(enough: () => Promise<boolean>, inside: string | null, among: () => Promise<string[]> = folders): Promise<boolean> {
    if (await enough()) return true;
    const spare: { folder: string; commit: string | null; at: number }[] = [];
    for (const folder of await among()) {
      const s = await stateOf(folder);
      if (s.closedAt !== null) spare.push({ folder, commit: null, at: Number.NEGATIVE_INFINITY });
      else for (const c of await copiesOf(folder)) if (c.commit !== s.ready?.commit) spare.push({ folder, commit: c.commit, at: (await lastRead(folder, c.commit)) ?? 0 });
    }
    spare.sort((a, b) => a.at - b.at);
    for (const x of spare) {
      const drop = async () => {
        if (x.commit === null) return forget(x.folder);
        // It may have come back into use since the list was made.
        const s = await stateOf(x.folder);
        if (x.commit !== s.ready?.commit) for (const c of await copiesOf(x.folder)) if (c.commit === x.commit) await discard(filesAt(x.folder, c.commit, c.rules));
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

  async function makeFiles(folder: string, commit: string, deny: readonly string[], rules: string): Promise<void> {
    const part = join(code, `.part-${folder}-files`);
    await rm(part, { recursive: true, force: true });
    try {
      await o.git.filesOf(historyOf(folder), commit, part, deny);
      await toUtf8(part);
      await rename(part, filesAt(folder, commit, rules));
    } finally {
      await rm(part, { recursive: true, force: true });
    }
  }

  async function makeArchive(folder: string, commit: string, denied: (path: string) => boolean, rules: string, also: readonly string[]): Promise<string> {
    const part = join(code, `.part-${folder}-archive`);
    await rm(part, { recursive: true, force: true });
    try {
      await buildArchive({ full: (a) => o.git.started(historyOf(folder), a), read: (a) => o.git.started(part, a) }, part, commit, denied, also);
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
    const denied = (path: string) => deniedPath(path, at.deny);
    const committedAt = (await o.git.readHistory(history, ["show", "-s", "--format=%cI", at.commit], GIT_MS)).trim();
    const files = filesAt(folder, at.commit, rules);
    let archive = s.ready?.rulesId === rules ? s.ready.archive : null;
    // One made by an older version of this program, in too many pieces or gone is made again beside it.
    if (archive !== null) {
      const path = archiveAt(folder, archive);
      if (!archive.startsWith(`${rules}-${ARCHIVE_VERSION}-`) || !there(path) || (await refsOf(path)) === null || (await packsOf(path)) > PACKS_MAX) archive = null;
    }
    const forFiles = there(files) ? 0 : await sizeAt(history, at.commit, denied);
    const asks = async (forArchive: number) => {
      await room(folder, forFiles + forArchive, s.ready === null);
      promised.set(folder, forFiles + forArchive);
    };
    const versions: Record<string, Version> = {};
    for (const [commit, v] of Object.entries(s.versions)) if (commit !== at.commit && (await has(history, commit))) versions[commit] = v;
    try {
      if (archive !== null) {
        const path = archiveAt(folder, archive);
        await asks(grown);
        try {
          await updateArchive({ full: (a) => o.git.started(history, a), read: (a) => o.git.started(path, a) }, path, at.commit, denied);
        } catch (e) {
          if (stopped) throw e;
          console.warn(`[ai-runner] ${folder}: its archive is made again: ${words(e)}`);
          archive = null;
        }
      }
      if (archive === null) {
        await asks(await sizeOf(history));
        archive = await building(() => makeArchive(folder, at.commit, denied, rules, Object.keys(versions)));
      }
      if (!there(files)) await makeFiles(folder, at.commit, at.deny, rules);
      versions[at.commit] = { branch: at.branch, committedAt };
      await o.git.take(history, at.commit, Object.keys(versions));
      if (s.ready && s.ready.rulesId !== rules) {
        const before = past.get(folder) ?? new Set<string>();
        before.add(s.ready.rulesId).delete(rules);
        past.set(folder, before);
      }
      return await save(folder, { ready: { branch: at.branch, commit: at.commit, committedAt, rulesId: rules, archive }, versions });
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
  /** The files of an earlier commit, dropped to make room, made again for the conversation that still reads it. */
  function restore(folder: string, commit: string, deny: readonly string[]): void {
    const key = readKey(folder, commit);
    if (underway.has(key)) return;
    underway.add(key);
    goOn(`${key}: not made again`, () =>
      alone(folder, async () => {
        const rules = rulesIdOf(deny);
        if (there(filesAt(folder, commit, rules))) return;
        try {
          const need = await sizeAt(historyOf(folder), commit, (p) => deniedPath(p, deny));
          await room(folder, need, false);
          promised.set(folder, need);
          await makeFiles(folder, commit, deny, rules);
          lost.delete(key);
        } catch (e) {
          lost.set(key, now());
          throw e;
        } finally {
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
    return accepted === tip || o.git.readHistory(history, ["merge-base", "--is-ancestor", accepted, tip], GIT_MS).then(() => true, () => false);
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
      // git's and ssh's own words, for whoever runs the runner (keys never reach them).
      console.warn(`[ai-runner] repository ${repo.id}: ${words(e)}`);
      const failures = (before.print === repo.print ? before.failures : 0) + 1;
      const wait = error === "tooBig" ? TOO_BIG_MS : Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (failures - 1));
      await mkdir(dirOf(folder), { recursive: true });
      await rm(`${history}.new`, { recursive: true, force: true });
      // A history nobody can read anything of only takes the space that is missing.
      if (e instanceof NoRoom && first) await discard(history);
      // What was ready stays ready.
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
    const { ready, versions, closedAt } = await stateOf(folder);
    const preparing: Located = { ok: false, why: "preparing" };
    if (!ready || closedAt !== null || rulesIdOf(source.deny) !== source.rulesId) return preparing;
    if (ready.rulesId !== source.rulesId || !whole(folder, ready)) {
      if (!past.get(folder)?.has(source.rulesId)) remake(folder, source.deny);
      return preparing;
    }
    const commit = source.pinnedCommit ?? ready.commit;
    const version = Object.hasOwn(versions, commit) ? versions[commit] : null;
    if (!version) return { ok: false, why: "commitGone" };
    noteRead(folder, commit);
    if (!there(filesAt(folder, commit, ready.rulesId))) {
      if (now() - (lost.get(readKey(folder, commit)) ?? Number.NEGATIVE_INFINITY) < BACKOFF_MS) return { ok: false, why: "commitGone" };
      restore(folder, commit, source.deny);
      return preparing;
    }
    return { ok: true, at: { key: folder, branch: version.branch, readCommit: commit, committedAt: version.committedAt, latestCommit: ready.commit, rulesId: ready.rulesId } };
  }

  /** `fn` over what was located, which stays there until it is over. It may have waited its turn a while: what is no longer there is said. */
  async function reads<T>(source: ReadSource, at: RunnerSourceRead, fn: (place: Place) => Promise<T>): Promise<T> {
    const { ready, closedAt } = await stateOf(at.key);
    if (!ready || closedAt !== null || ready.rulesId !== at.rulesId) throw new ReadingStopped("preparing");
    const [files, archive] = [filesAt(at.key, at.readCommit, at.rulesId), archiveAt(at.key, ready.archive)];
    if (!there(files) || !there(archive)) throw new ReadingStopped("commitGone");
    const release = hold([files, archive]);
    try {
      return await fn({ source, at, files, archive, denied: (parts) => deniedPath(parts.join("/"), source.deny), git: o.git });
    } finally {
      release();
    }
  }

  /** Long answers kept a while in memory, so their next parts aren't read again (a version never changes: neither do they). */
  const long = new Map<string, string>();
  let held = 0;
  async function remembered(key: string, make: () => Promise<string>): Promise<string> {
    const known = long.get(key);
    if (known !== undefined) return known;
    const text = await make();
    // Two who asked the same at once: counted once.
    if (!long.has(key) && text.length > PART_CHARS && text.length <= LONG_CHARS) {
      long.set(key, text);
      held += text.length;
      // The oldest go first: a Map keeps the order they came in.
      for (const [k, t] of long) {
        if (held <= LONG_CHARS) break;
        long.delete(k);
        held -= t.length;
      }
    }
    return text;
  }

  /** One of the older tools over a repository's copy: the version asked (a commit's hash or its start), else the one ready. */
  async function call(r: { id: number; url: string; sourceVersion?: number; commit: string | null; deny: readonly string[]; part: number }, c: RepoToolCall): Promise<ToolAnswer> {
    const [, , address] = folderOf(r).split(".");
    // Asked without its version: the latest at that address.
    const mine = (await folders()).filter((f) => f.startsWith(`${r.id}.`) && f.endsWith(`.${address}`)).sort((a, b) => Number(b.split(".")[1]) - Number(a.split(".")[1]));
    const key = r.sourceVersion === undefined ? (mine[0] ?? folderOf(r)) : folderOf(r);
    const { ready, versions } = await stateOf(key);
    const current: ReadVersion | null = ready && { branch: ready.branch, commit: ready.commit, committedAt: ready.committedAt };
    const asked = r.commit?.toLowerCase();
    const found = asked === undefined ? [null] : Object.keys(versions).filter((v) => v.startsWith(asked));
    const source: ReadSource = { key, folder: "repository", aliases: [], pinnedCommit: found.length === 1 ? found[0] : null, deny: [...r.deny], rulesId: rulesIdOf(r.deny) };
    const located = await locate(source);
    if (!located.ok) return { ok: false, code: located.why, current: located.why === "preparing" ? null : current };
    if (found.length !== 1) return { ok: false, code: "commitGone", current };
    const { at } = located;
    const version: ReadVersion = { branch: at.branch, commit: at.readCommit, committedAt: at.committedAt };
    try {
      return await reads(source, at, async (place) => {
        const h: History = {
          dir: place.files,
          denied: place.denied,
          history: place.archive,
          commit: at.readCommit,
          git: o.git,
          known: async (other) => {
            for (const from of [TIP, at.readCommit]) if (await o.git.readHistory(place.archive, ["merge-base", "--is-ancestor", other, from], GIT_MS).then(() => true, () => false)) return true;
            return false;
          },
        };
        const text = await remembered(JSON.stringify([key, at.readCommit, at.rulesId, c]), () => reading(() => run(h, c)));
        return { ok: true, version, ...partOf(text, r.part), error: false };
      });
    } catch (e) {
      if (e instanceof ToolError) return { ok: true, version, text: e.message.slice(0, 4_000), part: 1, parts: 1, error: true };
      if (e instanceof ReadingStopped) return { ok: false, code: e.code === "commitGone" ? "commitGone" : "preparing", current };
      throw e;
    }
  }

  /** At start: what a stop left half made goes, and the locks git left, which would stop it for good. */
  async function clean(): Promise<void> {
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
    call,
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

function run(h: History, c: RepoToolCall): Promise<string> {
  switch (c.tool) {
    case "ls":
      return ls(h, c.args);
    case "find":
      return find(h, c.args);
    case "grep":
      return grep(h, c.args);
    case "read":
      return read(h, c.args);
    case "log":
      return log(h, c.args);
    case "show":
      return show(h, c.args);
    case "blame":
      return blame(h, c.args);
    case "diff":
      return diff(h, c.args);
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
