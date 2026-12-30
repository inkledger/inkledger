// The copies of the repositories people may read (docs/work/reference-code.md), on the runner's volume:
//   code/<id>-<address hash>/repo.git               the branch's whole history (git.ts fetchHistory)
//   code/<id>-<address hash>/files/<commit>-<rules>/ its files at a commit, less the paths never read
//   code/<id>-<address hash>/used/<commit>-<rules>   when those files were last read (its mtime)
//   code/<id>-<address hash>/state.json              the copy ready to read, and how the last look went
// The server says which repositories there are and which it can reach now; the runner looks at each
// one's branch and makes a new copy only when it moved (or what is left out changed). A copy is made
// aside and renamed, so half a copy is never read; the one ready stays readable while the next is made
// and whatever goes wrong. Earlier commits are kept a day after they were last read: a conversation
// goes on with the version it began with. The runner holds no key: each look brings the ones it needs.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { singleFlight } from "../../lib/locks";
import type { ReadVersion, RepoToolCall, ToolAnswer } from "../tools";
import { PART_CHARS, partOf } from "../tools";
import { find, grep, ls, read, ToolError } from "./files";
import { deniedPath, GitFailure, TIP, type Git } from "./git";
import { blame, diff, log, show, type History } from "./history";
import type { CopyState, SyncAnswer, SyncError, SyncRepo, SyncRequest } from "./protocol";

/** Told apart by what is left out of them: bump it when the rules themselves change (git.ts, contracts/codeTools.ts). */
const RULES = 1;
/** Looks at one repository are at least this far apart, however often the server asks. */
const LOOK_MS = 90_000;
const BACKOFF_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
export const KEEP_MS = 24 * 3_600_000;
export const FIRST_FETCH_MS = 30 * 60_000;
/** A reading is written down at most this often. */
const USED_EVERY_MS = 5 * 60_000;
/** Long answers held in memory, all together (chars). */
const LONG_CHARS = 64 * 1024 * 1024;

type Ready = ReadVersion & { copy: string };
type Stored = { print: string; ready: Ready | null; checkedAt: number | null; error: SyncError | null; failures: number; nextTryAt: number };
const NEW: Stored = { print: "", ready: null, checkedAt: null, error: null, failures: 0, nextTryAt: 0 };

export type LibraryOptions = {
  root: string;
  git: Pick<Git, "tip" | "fetchHistory" | "filesOf" | "readHistory">;
  maxBytes: number;
  now?: () => number;
  /** Repositories fetched at once */
  parallel?: number;
  /** The space some folders take (tests: their own); else `du` */
  sizeOf?: (dir: string) => Promise<number>;
  /** Told when a look at a repository is over (tests wait on it) */
  onLooked?: (id: number) => void;
};

const du = (dir: string): Promise<number> =>
  new Promise((resolve) => execFile("du", ["-sk", "--", dir], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (_err, out) => resolve(Number(/^(\d+)/.exec(String(out))?.[1] ?? 0) * 1024)));

/** The rules a copy was made with, in short: the same globs in any order give the same. */
export const rulesHash = (deny: readonly string[]): string => createHash("sha256").update(JSON.stringify([RULES, [...new Set(deny.map((g) => g.trim()))].sort()])).digest("hex").slice(0, 12);

export const folderName = (r: { id: number; url: string }): string => `${r.id}-${createHash("sha256").update(r.url).digest("hex").slice(0, 12)}`;

export function createLibrary(o: LibraryOptions) {
  const now = o.now ?? Date.now;
  const code = join(o.root, "code");
  const looks = singleFlight<string, void>();
  const states = new Map<string, Stored>();
  /** Copies being read now, and when each was last written down as read */
  const readers = new Map<string, number>();
  const noted = new Map<string, number>();
  let used = 0;
  let measured = false;
  let full = false;

  /** Repositories fetched at once, and reads at once. */
  const inTurn = createSlots(o.parallel ?? 2);
  const reading = createSlots(6);
  const underway = new Set<string>();

  // --- what is known of a repository
  async function stateOf(folder: string): Promise<Stored> {
    const known = states.get(folder);
    if (known) return known;
    let s = NEW;
    try {
      s = { ...NEW, ...(JSON.parse(await readFile(join(code, folder, "state.json"), "utf8")) as Partial<Stored>) };
    } catch {
      // None yet, or cut off: looked at anew.
    }
    if (s.ready && !existsSync(join(code, folder, "files", s.ready.copy))) s = { ...s, ready: null };
    states.set(folder, s);
    return s;
  }
  async function keep(folder: string, s: Stored): Promise<void> {
    states.set(folder, s);
    const file = join(code, folder, "state.json");
    await writeFile(`${file}.part`, JSON.stringify(s));
    await rename(`${file}.part`, file);
  }

  /** Out of sight at once, then deleted: whoever still has a file of it open reads it to the end. */
  async function discard(path: string): Promise<void> {
    const gone = join(code, `.gone-${createHash("sha256").update(path + String(now())).digest("hex").slice(0, 16)}`);
    try {
      await rename(path, gone);
    } catch {
      return;
    }
    await rm(gone, { recursive: true, force: true });
  }

  const usedFile = (folder: string, copy: string) => join(code, folder, "used", copy);
  async function noteUsed(folder: string, copy: string): Promise<void> {
    const key = `${folder}/${copy}`;
    const at = now();
    if (at - (noted.get(key) ?? 0) < USED_EVERY_MS) return;
    noted.set(key, at);
    const file = usedFile(folder, copy);
    await mkdir(join(code, folder, "used"), { recursive: true });
    await writeFile(file, "");
    await utimes(file, at / 1000, at / 1000);
  }

  const copiesOf = async (folder: string): Promise<string[]> => (await readdir(join(code, folder, "files")).catch(() => [] as string[])).filter((n) => /^[0-9a-f]{40,64}-[0-9a-f]{12}$/.test(n));

  // --- making room
  /** Copies no longer the one ready, oldest reading first: past a day they go; past the space there is, sooner. Never one being read. */
  async function tidy(): Promise<void> {
    const spare: { folder: string; copy: string; at: number }[] = [];
    for (const folder of await folders()) {
      const { ready } = await stateOf(folder);
      for (const copy of await copiesOf(folder)) {
        if (copy === ready?.copy || readers.get(`${folder}/${copy}`)) continue;
        const at = await stat(usedFile(folder, copy)).then((s) => s.mtimeMs, () => 0);
        spare.push({ folder, copy, at });
      }
    }
    spare.sort((a, b) => a.at - b.at);
    const drop = async (x: (typeof spare)[number]) => {
      noted.delete(`${x.folder}/${x.copy}`);
      await discard(join(code, x.folder, "files", x.copy));
      await rm(usedFile(x.folder, x.copy), { force: true });
    };
    const old = spare.filter((x) => now() - x.at > KEEP_MS);
    for (const x of old) await drop(x);
    await measure();
    for (const x of spare.filter((s) => !old.includes(s))) {
      if (used <= o.maxBytes) break;
      if (readers.get(`${x.folder}/${x.copy}`)) continue;
      await drop(x);
      await measure();
    }
    full = used > o.maxBytes;
  }
  async function measure(): Promise<void> {
    used = existsSync(code) ? await (o.sizeOf ?? du)(code) : 0;
    measured = true;
  }
  const folders = async (): Promise<string[]> => (await readdir(code).catch(() => [] as string[])).filter((n) => /^\d+-[0-9a-f]{12}$/.test(n));

  // --- looking at a repository
  async function look(repo: SyncRepo, folder: string): Promise<void> {
    const before = await stateOf(folder);
    const dir = join(code, folder);
    const history = join(dir, "repo.git");
    let changed = false;
    try {
      await mkdir(join(dir, "files"), { recursive: true });
      const tip = await o.git.tip(repo);
      const rules = rulesHash(repo.deny);
      let ready = before.ready;
      if (!ready || ready.copy !== `${tip.commit}-${rules}` || ready.branch !== tip.branch) {
        // No room for a repository that isn't here yet; the ones that are go on being followed.
        if (full && !ready) throw new Full();
        const commit = await o.git.fetchHistory(repo, history, tip.branch, FIRST_FETCH_MS);
        const copy = `${commit}-${rules}`;
        const files = join(dir, "files", copy);
        if (!existsSync(files)) {
          const part = join(code, `.part-${folder}`);
          await rm(part, { recursive: true, force: true });
          await o.git.filesOf(history, commit, part, repo.deny);
          await rename(part, files);
        }
        noted.delete(`${folder}/${copy}`);
        await noteUsed(folder, copy);
        const committedAt = (await o.git.readHistory(history, ["show", "-s", "--format=%cI", commit], 60_000)).trim();
        ready = { branch: tip.branch, commit, committedAt, copy };
        changed = true;
      }
      await keep(folder, { print: repo.print, ready, checkedAt: now(), error: null, failures: 0, nextTryAt: 0 });
    } catch (e) {
      const error: SyncError = e instanceof Full ? "full" : e instanceof GitFailure ? (e.code === "git" ? "repoUnreachable" : e.code) : "failed";
      // git's and ssh's own words, for whoever runs the runner (keys never reach them).
      console.warn(`[ai-runner] repository ${repo.id}: ${e instanceof Error ? e.message : String(e)}`);
      const failures = (before.print === repo.print ? before.failures : 0) + 1;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (failures - 1));
      await mkdir(dir, { recursive: true });
      // What was ready stays ready.
      await keep(folder, { ...before, print: repo.print, checkedAt: now(), error, failures, nextTryAt: now() + wait });
    }
    if (changed || !measured) await tidy();
  }

  /** Whether a repository is looked at now: its settings changed or it was asked for, else not too soon, and later after each failure. */
  function due(s: Stored, repo: SyncRepo, asked: boolean): boolean {
    if (asked || s.print !== repo.print) return true;
    // A host showing another key is not asked again until an administrator confirmed one (the print changes).
    if (s.error === "hostKey") return false;
    return s.error ? now() >= s.nextTryAt : s.checkedAt === null || now() - s.checkedAt >= LOOK_MS;
  }

  async function answer(): Promise<SyncAnswer> {
    if (!measured) await measure();
    const repos: CopyState[] = [];
    for (const folder of await folders()) {
      const s = await stateOf(folder);
      const ready = s.ready && { branch: s.ready.branch, commit: s.ready.commit, committedAt: s.ready.committedAt };
      repos.push({ id: Number(folder.split("-")[0]), folder, print: s.print, busy: underway.has(folder), ready, checkedAt: s.checkedAt, error: s.error });
    }
    return { repos, usedBytes: used, maxBytes: o.maxBytes, full };
  }
  /**
   * The server's word on the repositories: the ones no longer among `keep` go (whatever could not be
   * reached now is still among them, and stays), the ones in `repos` are looked at when due. Answers
   * at once with how each stands; the looking goes on.
   */
  async function sync(req: SyncRequest): Promise<SyncAnswer> {
    await mkdir(code, { recursive: true });
    const kept = new Set(req.keep.map(folderName));
    for (const folder of await folders()) {
      if (kept.has(folder) || underway.has(folder)) continue;
      states.delete(folder);
      void discard(join(code, folder)).then(measure);
    }
    for (const repo of req.repos) {
      const folder = folderName(repo);
      if (underway.has(folder) || !kept.has(folder) || !due(await stateOf(folder), repo, req.now.includes(repo.id))) continue;
      underway.add(folder);
      void looks
        .run(folder, () => inTurn(() => look(repo, folder)))
        .catch((e: unknown) => console.warn(`[ai-runner] repository ${repo.id}: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          underway.delete(folder);
          o.onLooked?.(repo.id);
        });
    }
    return answer();
  }

  // --- reading
  /** Long answers kept a while in memory, so their next parts aren't read again (a version never changes: neither do they). */
  const long = new Map<string, string>();
  let held = 0;
  async function whole(key: string, make: () => Promise<string>): Promise<string> {
    const known = long.get(key);
    if (known !== undefined) return known;
    const text = await make();
    if (text.length > PART_CHARS && text.length <= LONG_CHARS) {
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

  /** One tool over a repository's copy: the version asked (a commit's hash or its start), else the one ready. */
  async function call(r: { id: number; url: string; commit: string | null; deny: readonly string[]; part: number }, c: RepoToolCall): Promise<ToolAnswer> {
    const folder = folderName(r);
    const { ready } = await stateOf(folder);
    const current: ReadVersion | null = ready && { branch: ready.branch, commit: ready.commit, committedAt: ready.committedAt };
    if (!ready || !current) return { ok: false, code: "preparing", current: null };
    const rules = rulesHash(r.deny);
    // The version asked: the copy made with today's rules when there is one.
    const all = r.commit === null ? [ready.copy] : (await copiesOf(folder)).filter((n) => n.startsWith(r.commit!.toLowerCase()));
    const commits = new Set(all.map((n) => n.split("-")[0]));
    const copy = commits.size === 1 ? (all.find((n) => n.endsWith(`-${rules}`)) ?? all[0]) : undefined;
    if (!copy) return { ok: false, code: "commitGone", current };
    const key = `${folder}/${copy}`;
    readers.set(key, (readers.get(key) ?? 0) + 1);
    const history = join(code, folder, "repo.git");
    const commit = copy.split("-")[0];
    try {
      await noteUsed(folder, copy);
      const version =
        commit === ready.commit
          ? current
          : { branch: ready.branch, commit, committedAt: (await o.git.readHistory(history, ["show", "-s", "--format=%cI", commit], 60_000).catch(() => "")).trim() };
      const h: History = {
        dir: join(code, folder, "files", copy),
        denied: (parts) => deniedPath(parts.join("/"), r.deny),
        history,
        commit,
        git: o.git,
        known: async (other) => {
          for (const from of [TIP, commit]) if (await o.git.readHistory(history, ["merge-base", "--is-ancestor", other, from], 60_000).then(() => true, () => false)) return true;
          return false;
        },
      };
      try {
        const text = await whole(JSON.stringify([key, rules, c]), () => reading(() => run(h, c)));
        return { ok: true, version, ...partOf(text, r.part), error: false };
      } catch (e) {
        if (e instanceof ToolError) return { ok: true, version, text: e.message.slice(0, 4_000), part: 1, parts: 1, error: true };
        throw e;
      }
    } finally {
      const left = (readers.get(key) ?? 1) - 1;
      if (left > 0) readers.set(key, left);
      else readers.delete(key);
    }
  }

  /** At start: what a stop left half made goes. */
  async function clean(): Promise<void> {
    for (const name of await readdir(code).catch(() => [] as string[])) if (/^\.(gone|part)-/.test(name)) await rm(join(code, name), { recursive: true, force: true });
  }

  return { sync, state: answer, call, clean, settled: () => Promise.allSettled(looks.pending()) };
}

export type Library = ReturnType<typeof createLibrary>;

class Full extends Error {
  constructor() {
    super("no space left for another repository");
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
