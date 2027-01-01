import { afterAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { createCodeTools } from "./codeTools";
import { createGit } from "./git";
import { createLibrary, KEEP_MS, type LibraryOptions } from "./library";
import type { ReadSource, SyncRepo } from "./protocol";
import { PACKS_MAX } from "./archive";
import { rulesIdOf, sourceKeyOf } from "../tools";
import { gitIn, HOST_KEY } from "./gitSim";

// The copies people read, with real git over file:// (a runner built for tests): what is ready stays
// readable whatever happens to the next one, and nothing is deleted under whoever reads it.
const base = mkdtempSync(join(tmpdir(), "ikl-library-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
vi.spyOn(console, "warn").mockImplementation(() => undefined);

const MB = 1024 ** 2;
const GB = 1024 ** 3;
let made = 0;
const tools = createCodeTools();
const never = new AbortController().signal;

/** A repository on its host, and what is done to it. */
function host() {
  const dir = join(base, `host-${++made}`);
  mkdirSync(dir);
  const sh = (...args: string[]) => gitIn(dir, args);
  const commit = (files: Record<string, string | Buffer>, message = "a change"): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    sh("add", "-A");
    sh("commit", "-q", "--allow-empty", "-m", message);
    return sh("rev-parse", "HEAD");
  };
  sh("init", "-q", "-b", "main");
  const first = commit({ "a.txt": "one\n" }, "first");
  return { dir, sh, commit, first };
}
type Host = ReturnType<typeof host>;

const repo = (id: number, h: Host, over: Partial<SyncRepo> = {}): SyncRepo => ({
  id,
  url: "file://" + h.dir,
  host: "git.example.it",
  ip: "10.0.0.7",
  port: 22,
  hostKey: HOST_KEY,
  privateKey: "unused over file://",
  branch: "main",
  deny: [],
  print: "settings",
  ...over,
});

function library(over: Partial<LibraryOptions> = {}, root = join(base, `root-${++made}`)) {
  const clock = { now: 1_800_000_000_000 };
  const git = createGit({ root, protocol: "file" });
  const lib = createLibrary({ root, git, maxBytes: 20 * GB, now: () => clock.now, freeBytes: async () => 100 * GB, ...over });
  const code = join(root, "code");
  return {
    root,
    code,
    clock,
    git,
    lib,
    /** One look at these repositories, over when it is done */
    async look(...repos: SyncRepo[]) {
      await lib.sync({ keep: repos.map((r) => ({ id: r.id, url: r.url })), repos, now: repos.map((r) => r.id) });
      await lib.settled();
      return (await lib.state()).repos;
    },
    /** a.txt as a reading gives it, or why there is none */
    async call(r: SyncRepo, over: { commit?: string; deny?: string[] } = {}) {
      const source = sourceOf(r, over);
      const located = await lib.locate(source);
      if (!located.ok) return located;
      const { error, found } = await lib.reads(source, located.at, (place) => tools.run(place, { tool: "read", args: { files: [{ file_path: "a.txt" }] } }, never));
      return { ok: !error, commit: located.at.readCommit, text: found?.kind === "read" ? found.files[0].text((p) => p) : "" };
    },
    folder: () => join(code, readdirSync(code).find((n) => /^\d/.test(n)) ?? "none"),
  };
}

const sourceOf = (r: SyncRepo, over: { commit?: string; deny?: string[] } = {}): ReadSource => {
  const deny = over.deny ?? r.deny;
  return { key: sourceKeyOf({ id: r.id, url: r.url, sourceVersion: 1 }), folder: "shop", aliases: [], pinnedCommit: over.commit ?? null, deny, rulesId: rulesIdOf(deny) };
};

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => (open = r));
  let reached: () => void = () => undefined;
  const arrived = new Promise<void>((r) => (reached = r));
  return { open, opened, reached, arrived };
}

// Real git processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the copies people read", { timeout: 240_000 }, () => {
  it("never deletes a copy that came back into use while room was being made", async () => {
    const [one, two] = [host(), host()];
    const held = gate();
    const lookedAt = gate();
    let full = false;
    let hold = false;
    const w: ReturnType<typeof library> = library({
      maxBytes: 50 * MB,
      onLooked: (id) => id === 1 && full && lookedAt.open(),
      sizeOf: async (dir) => {
        if (dir !== w.code) return 1024;
        // The first commit's files are gone, the second's are next on the list already made: held right there.
        const files = readdirSync(w.code).filter((n) => n.startsWith("1")).flatMap((n) => readdirSync(join(w.code, n, "files")));
        if (hold && !files.some((n) => n.startsWith(one.first))) {
          hold = false;
          held.reached();
          await held.opened;
        }
        return full ? 60 * MB : 1024;
      },
    });
    const [a, b] = [repo(1, one), repo(2, two)];
    const keep = [a, b].map((r) => ({ id: r.id, url: r.url }));
    await w.look(a);
    expect(await w.call(a)).toMatchObject({ ok: true });
    w.clock.now += 1_000;
    const second = one.commit({ "a.txt": "two\n" });
    await w.look(a);
    expect(await w.call(a)).toMatchObject({ ok: true });
    one.commit({ "a.txt": "three\n" });
    await w.look(a);
    [full, hold] = [true, true];
    await w.lib.sync({ keep, repos: [b], now: [2] });
    // Over without having had to make room: something went wrong before it, and the state says what.
    const over = w.lib.settled().then(async () => Promise.reject(new Error(`never held: ${JSON.stringify(await w.lib.state())}`)));
    await Promise.race([held.arrived, over]);
    over.catch(() => undefined);
    one.sh("reset", "-q", "--hard", second);
    await w.lib.sync({ keep, repos: [a], now: [1] });
    await lookedAt.opened;
    held.open();
    await w.lib.settled();
    expect(await w.call(a)).toMatchObject({ ok: true, commit: second });
  });

  it("lets another repository in once one was closed to everyone", async () => {
    const [one, two] = [host(), host()];
    const w: ReturnType<typeof library> = library({
      maxBytes: 50 * MB,
      sizeOf: async (dir) => (dir === w.code ? readdirSync(w.code).filter((n) => /^\d/.test(n) && existsSync(join(w.code, n, "files")) && readdirSync(join(w.code, n, "files")).length > 0).length * 60 * MB : 1024),
    });
    await w.look(repo(1, one));
    expect((await w.lib.state()).full).toBe(true);
    await w.look(repo(2, two));
    expect((await w.look(repo(2, two))).find((r) => r.id === 2)).toMatchObject({ error: null, ready: { commit: two.first } });
  });

  it("goes on after a stop in the middle of a fetch left its locks", async () => {
    const h = host();
    const before = library();
    await before.look(repo(1, h));
    writeFileSync(join(before.folder(), "repo.git/refs/inkledger/tip.lock"), "");
    writeFileSync(join(before.folder(), "repo.git/packed-refs.lock"), "");
    writeFileSync(join(before.folder(), "repo.git/objects/pack/tmp_pack_cutoff"), "half a pack");
    const next = h.commit({ "a.txt": "two\n" });
    const after = library({}, before.root);
    await after.lib.clean();
    expect(readdirSync(join(after.folder(), "repo.git/objects/pack")).filter((n) => n.startsWith("tmp_"))).toEqual([]);
    expect(await after.look(repo(1, h))).toMatchObject([{ error: null, ready: { commit: next } }]);
  });

  it("makes a history anew beside one that is broken, the last copy readable all along", async () => {
    const h = host();
    const w = library();
    await w.look(repo(1, h));
    writeFileSync(join(w.folder(), "repo.git/HEAD"), "not a repository any more\n");
    const next = h.commit({ "a.txt": "two\n" });
    expect(await w.look(repo(1, h))).toMatchObject([{ error: "failed", ready: { commit: h.first } }]);
    expect(await w.call(repo(1, h))).toMatchObject({ ok: true, commit: h.first });
    await w.look(repo(1, h));
    expect(await w.look(repo(1, h))).toMatchObject([{ error: null, ready: { commit: next } }]);
  });

  it("closes a repository to new readings at once, and deletes it only a day later", async () => {
    const h = host();
    const held = gate();
    const w = library();
    const slow = library({}, w.root);
    const r = repo(1, h);
    await slow.look(r);
    const located = await slow.lib.locate(sourceOf(r));
    if (!located.ok) throw new Error(located.why);
    const reading = slow.lib.reads(sourceOf(r), located.at, async (place) => {
      held.reached();
      await held.opened;
      return readFile(join(place.files, "a.txt"), "utf8");
    });
    await held.arrived;
    await slow.lib.sync({ keep: [], repos: [], now: [] });
    await slow.lib.settled();
    held.open();
    expect(await reading).toBe("one\n");
    expect(await slow.call(r)).toMatchObject({ ok: false, why: "preparing" });
    expect((await slow.lib.state()).repos).toEqual([]);
    slow.clock.now += KEEP_MS + 1;
    await slow.lib.sync({ keep: [], repos: [], now: [] });
    await slow.lib.settled();
    expect(readdirSync(slow.code).filter((n) => /^\d/.test(n))).toEqual([]);
  });

  it("never reads a copy made by rules no longer in force", async () => {
    const h = host();
    const w = library();
    await w.look(repo(1, h));
    expect(await w.call(repo(1, h))).toMatchObject({ ok: true });
    expect(await w.call(repo(1, h), { deny: ["docs/**"] })).toMatchObject({ ok: false, why: "preparing" });
    expect(await w.call(repo(1, h), { deny: ["docs/**"], commit: h.first })).toMatchObject({ ok: false });
  });

  it("fetches nothing under the space the disk must keep, and goes on giving the last copy", async () => {
    const h = host();
    let free = 100 * GB;
    let fetched = 0;
    const git = createGit({ root: join(base, `root-${made + 2}`), protocol: "file" });
    const w = library({ freeBytes: async () => free, reserveBytes: 10 * GB, git: { ...git, fetchHistory: (...args) => (fetched++, git.fetchHistory(...args)) } });
    await w.look(repo(1, h));
    expect(fetched).toBe(1);
    h.commit({ "a.txt": "two\n" });
    free = 9 * GB;
    expect(await w.look(repo(1, h))).toMatchObject([{ error: "lowDisk", ready: { commit: h.first } }]);
    expect(fetched).toBe(1);
    expect(await w.call(repo(1, h))).toMatchObject({ ok: true, commit: h.first });
  });

  // --- by identity and by rules (what api/code/reading.ts asks)
  const source = (r: SyncRepo, over: Partial<ReadSource> = {}): ReadSource => ({ key: sourceKeyOf({ id: r.id, url: r.url, sourceVersion: r.sourceVersion ?? 1 }), folder: "shop", aliases: [], pinnedCommit: null, deny: r.deny, rulesId: rulesIdOf(over.deny ?? r.deny), ...over });
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["--git-dir", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  /** Where a source is read now, and its first file. */
  async function readOf(w: ReturnType<typeof library>, s: ReadSource) {
    const at = await w.lib.locate(s);
    if (!at.ok) return at.why;
    return w.lib.reads(s, at.at, async (place) => ({ commit: at.at.readCommit, latest: at.at.latestCommit, branch: at.at.branch, text: readFileSync(join(place.files, "a.txt"), "utf8"), place }));
  }

  it("gives a reading the files in UTF-8 and a history without what may not be read", async () => {
    const h = host();
    const binary = Buffer.from([0x50, 0x00, 0xe0, 0x0a, 0xff]);
    h.commit({ "latin.txt": Buffer.from("attivit\xe0 \x80\r\nsecond\n", "latin1"), "utf8.txt": "\ufeffattività\r\n", "photo.bin": binary, "big.txt": Buffer.from("perch\xe9 no\n".repeat(150_000), "latin1"), "vault/key.txt": "SECRET\n" });
    const w = library();
    const r = repo(1, h, { deny: ["vault/**"] });
    await w.look(r);
    const got = await readOf(w, source(r));
    if (typeof got === "string") throw new Error(got);
    const file = (name: string) => readFileSync(join(got.place.files, name));
    expect(file("latin.txt").toString("utf8")).toBe("attività €\r\nsecond\n");
    expect(file("utf8.txt").toString("utf8")).toBe("\ufeffattività\r\n");
    expect(file("photo.bin").equals(binary)).toBe(true);
    expect(file("big.txt").toString("utf8")).toBe("perché no\n".repeat(150_000));
    expect(existsSync(join(got.place.files, "vault"))).toBe(false);
    expect(got.place.denied(["vault", "key.txt"])).toBe(true);
    // The history: the same commits and contents, the denied one not there at all.
    expect(git(got.place.archive, "rev-parse", "refs/inkledger/tip")).toBe(got.commit);
    const secret = h.sh("rev-parse", "HEAD:vault/key.txt");
    expect(git(got.place.archive, "cat-file", "-p", secret)).toContain("[ikl-excluded:");
    expect(() => git(got.place.archive, "--no-replace-objects", "cat-file", "-p", secret)).toThrow();
    expect(git(got.place.archive, "rev-parse", `${got.commit}:latin.txt`)).toBe(h.sh("rev-parse", "HEAD:latin.txt"));
  });

  it("makes everything again by new rules from what is on the disk, the host not asked", async () => {
    const h = host();
    h.commit({ "docs/plan.txt": "SECRET\n" });
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    const old = await w.lib.locate(source(r));
    if (!old.ok) throw new Error(old.why);
    const blob = h.sh("rev-parse", "HEAD:docs/plan.txt");
    rmSync(h.dir, { recursive: true });
    const deny = ["docs/**"];
    // The host can't be reached: it is only among the ones kept, with its rules of now.
    await w.lib.sync({ keep: [{ id: 1, url: r.url, deny }], repos: [], now: [] });
    expect(await readOf(w, source(r, { deny }))).toBe("preparing");
    await w.lib.settled();
    const got = await readOf(w, source(r, { deny }));
    if (typeof got === "string") throw new Error(got);
    expect(existsSync(join(got.place.files, "docs"))).toBe(false);
    expect(() => git(got.place.archive, "--no-replace-objects", "cat-file", "-p", blob)).toThrow();
    // Nothing more is read by the rules of before, not even what was located by them; asked again, they change nothing.
    await expect(w.lib.reads(source(r), old.at, async () => "read")).rejects.toMatchObject({ code: "preparing" });
    expect(await readOf(w, source(r))).toBe("preparing");
    await w.lib.settled();
    expect(await readOf(w, source(r, { deny }))).toMatchObject({ commit: old.at.readCommit });
    expect(readdirSync(join(w.folder(), "archive"))).toHaveLength(1);
    expect(readdirSync(join(w.folder(), "files"))).toHaveLength(1);
  });

  it("reads nothing from an archive an older version of this program made: it is made again, the host not asked", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    rmSync(h.dir, { recursive: true });
    const [now] = readdirSync(join(w.folder(), "archive"));
    const before = now.replace(/^([0-9a-f]+)-\d+-/, "$1-1-");
    expect(before).not.toBe(now);
    renameSync(join(w.folder(), "archive", now), join(w.folder(), "archive", before));
    const state = join(w.folder(), "state.json");
    writeFileSync(state, readFileSync(state, "utf8").replaceAll(now, before));
    const next = library({}, w.root);
    expect(await readOf(next, source(r))).toBe("preparing");
    await next.lib.settled();
    expect(await readOf(next, source(r))).toMatchObject({ commit: h.first });
    expect(readdirSync(join(w.folder(), "archive")).join()).not.toContain(before);
  });

  it("makes a copy again as soon as a request brings rules it hasn't seen", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    const now = source(r, { deny: ["docs/**"] });
    expect(await readOf(w, now)).toBe("preparing");
    await w.lib.settled();
    expect(await readOf(w, now)).toMatchObject({ commit: h.first });
    // Rules and their short form must be the same ones.
    expect(await readOf(w, { ...now, deny: [] })).toBe("preparing");
  });

  it("doesn't take another project's history at the same address, until told it is the same project", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    h.sh("checkout", "-q", "--orphan", "other");
    const other = h.commit({ "a.txt": "another project\n" });
    h.sh("branch", "-q", "-f", "main", other);
    expect(await w.look(r)).toMatchObject([{ error: "otherHistory", otherTip: other, ready: { commit: h.first } }]);
    expect(await readOf(w, source(r))).toMatchObject({ commit: h.first, text: "one\n" });
    // Accepted: the same identity, and a conversation on the version of before goes on.
    expect(await w.look({ ...r, acceptedCommit: other })).toMatchObject([{ error: null, otherTip: null, ready: { commit: other } }]);
    expect(await readOf(w, source(r))).toMatchObject({ commit: other, text: "another project\n" });
    expect(await readOf(w, source(r, { pinnedCommit: h.first }))).toMatchObject({ commit: h.first, latest: other, text: "one\n" });
    // What was accepted once goes for what comes after it too.
    const next = h.commit({ "a.txt": "more\n" });
    h.sh("branch", "-q", "-f", "main", next);
    expect(await w.look({ ...r, acceptedCommit: other })).toMatchObject([{ error: null, ready: { commit: next } }]);
  });

  it("keeps a version read, with its branch's name, a day after its last reading, a branch written again or not; one never read goes at once", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    await readOf(w, source(r));
    const never = h.commit({ "a.txt": "never read\n" });
    await w.look(r);
    h.sh("reset", "-q", "--hard", h.first);
    h.sh("commit", "-q", "--amend", "-m", "written again");
    h.sh("branch", "-q", "-m", "main", "trunk");
    const last = h.commit({ "a.txt": "last\n" });
    // Written again, with a parent of its own: nothing in common, said to be the same project.
    const now = { ...r, branch: "trunk", acceptedCommit: last };
    await w.look(now);
    expect(readdirSync(join(w.folder(), "files")).map((n) => n.split("-")[0]).sort()).toEqual([h.first, last].sort());
    expect(await readOf(w, source(r, { pinnedCommit: never }))).toBe("commitGone");
    // The history it was read from had the one never read too: one of its own is made as soon as it is asked for.
    expect(await readOf(w, source(r, { pinnedCommit: h.first }))).toBe("preparing");
    await w.lib.settled();
    expect(await readOf(w, source(r, { pinnedCommit: h.first }))).toMatchObject({ commit: h.first, branch: "main", latest: last, text: "one\n" });
    w.clock.now += KEEP_MS - 1;
    await w.look(now);
    expect(await readOf(w, source(r, { pinnedCommit: h.first }))).toMatchObject({ commit: h.first });
    // Read just then: another day.
    w.clock.now += KEEP_MS + 1;
    await w.look(now);
    expect(await readOf(w, source(r, { pinnedCommit: h.first }))).toBe("commitGone");
    expect(git(join(w.folder(), "repo.git"), "for-each-ref", "--format=%(refname)")).toBe(`refs/inkledger/kept/${last}\nrefs/inkledger/tip`);
  });

  // --- a branch written again (force-push): what it dropped may now be only in a file left out
  /** Whether the history a source reads has this content, not only its placeholder. */
  const holds = (w: ReturnType<typeof library>, s: ReadSource, blob: string) =>
    readOf(w, s).then((got) => {
      if (typeof got === "string") return got;
      try {
        git(got.place.archive, "--no-replace-objects", "cat-file", "-e", blob);
        return true;
      } catch {
        return false;
      }
    });
  const SECRET = "TOKEN=SECRET\n";
  const archives = (w: ReturnType<typeof library>) => readdirSync(join(w.folder(), "archive"));

  it("gives nothing a branch written again no longer has in a file that may be read; whoever reads the version before still has it, for as long as it is kept", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h, { deny: [".env"] });
    const pushed = h.commit({ "key.txt": SECRET });
    const blob = h.sh("rev-parse", "HEAD:key.txt");
    await w.look(r);
    expect(await holds(w, source(r), blob)).toBe(true);
    h.sh("reset", "-q", "--hard", h.first);
    const last = h.commit({ ".env": SECRET });
    expect(h.sh("rev-parse", "HEAD:.env")).toBe(blob);
    await w.look(r);
    const got = await readOf(w, source(r));
    if (typeof got === "string") throw new Error(got);
    expect(got.commit).toBe(last);
    expect(git(got.place.archive, "log", "-p", "-STOKEN", last)).not.toContain("SECRET");
    expect(git(got.place.archive, "show", `${last}:.env`)).toContain("[ikl-excluded:");
    expect(await holds(w, source(r), blob)).toBe(false);
    expect(await holds(w, source(r, { pinnedCommit: pushed }), blob)).toBe(true);
    // The branch goes on: still not there.
    const next = h.commit({ "a.txt": "two\n" });
    await w.look(r);
    expect(await readOf(w, source(r))).toMatchObject({ commit: next });
    expect(await holds(w, source(r), blob)).toBe(false);
    expect(await holds(w, source(r, { pinnedCommit: pushed }), blob)).toBe(true);
    expect(archives(w)).toHaveLength(2);
    w.clock.now += KEEP_MS + 1;
    await w.look(r);
    expect(await readOf(w, source(r, { pinnedCommit: pushed }))).toBe("commitGone");
    expect(await holds(w, source(r), blob)).toBe(false);
    expect(archives(w)).toHaveLength(1);
  });

  it("gives an earlier version left behind with it only what that version had", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h, { deny: [".env"] });
    const read = h.commit({ ".env": SECRET });
    const blob = h.sh("rev-parse", "HEAD:.env");
    await w.look(r);
    expect(await holds(w, source(r), blob)).toBe(false);
    // Pushed by mistake and never read, then all of it written again.
    h.commit({ "key.txt": SECRET });
    await w.look(r);
    h.sh("reset", "-q", "--hard", h.first);
    h.commit({ "a.txt": "two\n" });
    await w.look(r);
    const pinned = source(r, { pinnedCommit: read });
    expect(await holds(w, pinned, blob)).toBe("preparing");
    await w.lib.settled();
    expect(await readOf(w, pinned)).toMatchObject({ commit: read, text: "one\n" });
    expect(await holds(w, pinned, blob)).toBe(false);
    // Nor has the one ready, which never had it at all.
    expect(await holds(w, source(r), blob)).toBe(false);
  });

  it("doesn't keep what a copy cut off half way had brought, once the branch is back where it was", async () => {
    const h = host();
    const root = join(base, "root-half");
    const real = createGit({ root, protocol: "file" });
    let broken = false;
    const w = library({ git: { ...real, take: async (dir, commit, kept) => {
      if (broken && commit) {
        broken = false;
        throw new Error("cut off");
      }
      return real.take(dir, commit, kept);
    } } }, root);
    const r = repo(1, h, { deny: [".env"] });
    const before = h.commit({ ".env": SECRET });
    const blob = h.sh("rev-parse", "HEAD:.env");
    await w.look(r);
    h.commit({ "key.txt": SECRET });
    broken = true;
    expect(await w.look(r)).toMatchObject([{ error: "failed", ready: { commit: before } }]);
    h.sh("reset", "-q", "--hard", before);
    expect(await w.look(r)).toMatchObject([{ error: null, ready: { commit: before } }]);
    expect(await holds(w, source(r), blob)).toBe(false);
  });

  it.each(["down", "another project", "started again"])("reads the version ready from an archive of its own once a later copy failed half way, its host %s", async (then) => {
    const h = host();
    const root = join(base, `root-half-${++made}`);
    const real = createGit({ root, protocol: "file" });
    // The archive in use is at the next commit already: what comes after fails once, or the runner stops there.
    let cut: "fails" | "stops" | null = null;
    const w: ReturnType<typeof library> = library({
      git: {
        ...real,
        take: async (dir, commit, kept) => {
          const how = cut;
          cut = null;
          if (how === "stops") w.lib.stop();
          if (how !== null) throw new Error("cut off");
          return real.take(dir, commit, kept);
        },
      },
    }, root);
    const r = repo(1, h, { deny: [".env"] });
    const before = h.commit({ ".env": SECRET });
    const blob = h.sh("rev-parse", "HEAD:.env");
    await w.look(r);
    h.commit({ "key.txt": SECRET });
    cut = then === "started again" ? "stops" : "fails";
    await w.look(r);
    // Dropped by its branch since: that content is in no file that may be read, and the host doesn't say so.
    h.sh("reset", "-q", "--hard", before);
    if (then === "another project") {
      h.sh("checkout", "-q", "--orphan", "other");
      h.sh("branch", "-q", "-f", "main", h.commit({ "a.txt": "another\n" }));
    } else rmSync(h.dir, { recursive: true });
    const next = then === "started again" ? library({}, root) : w;
    if (next !== w) {
      await next.lib.clean();
      expect(await readOf(next, source(r))).toBe("preparing");
      await next.lib.settled();
    }
    // At once, and after each look that publishes nothing.
    for (let i = 0; i < 2; i++) {
      expect(await readOf(next, source(r))).toMatchObject({ commit: before });
      expect(await holds(next, source(r), blob)).toBe(false);
      await next.look(r);
    }
    expect(archives(next)).toHaveLength(1);
  });

  it("goes on reading the version ready while the next is made in the same archive", async () => {
    const h = host();
    const root = join(base, `root-during-${++made}`);
    const real = createGit({ root, protocol: "file" });
    const r = repo(1, h);
    let during: unknown = null;
    let asks = false;
    const w: ReturnType<typeof library> = library({
      git: {
        ...real,
        // The archive is at the next commit already, which isn't published yet.
        take: async (...args) => {
          if (asks) during = await readOf(w, source(r));
          return real.take(...args);
        },
      },
    }, root);
    await w.look(r);
    const before = archives(w);
    asks = true;
    const next = h.commit({ "a.txt": "two\n" });
    await w.look(r);
    expect(during).toMatchObject({ commit: h.first, text: "one\n" });
    asks = false;
    expect(await readOf(w, source(r))).toMatchObject({ commit: next });
    expect(archives(w)).toEqual(before);
  });

  it("holds nothing its rules leave out at any step of a long life: rules changed, branches written again, copies cut off, a stop", async () => {
    const h = host();
    const root = join(base, `root-life-${++made}`);
    const real = createGit({ root, protocol: "file" });
    let cut = false;
    const git1 = {
      ...real,
      take: async (...args: Parameters<typeof real.take>) => {
        const now = cut;
        cut = false;
        if (now) throw new Error("cut off");
        return real.take(...args);
      },
    };
    let w = library({ git: git1 }, root);
    /** Where on the disk the content is, every object of every archive looked at, reachable or not, and every file; the history only fetched from has it all. */
    const where = async () => {
      await w.lib.settled();
      const inArchives = archives(w).filter((name) => git(join(w.folder(), "archive", name), "--no-replace-objects", "cat-file", "--batch-all-objects", "--batch").includes("SECRET"));
      const left = readdirSync(w.folder(), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.parentPath.includes("repo.git"));
      expect([...left.map((e) => e.name), ...readdirSync(w.code)].filter((n) => /^(tmp_|\.gone-|\.part-)|\.(lock|part|new)$/.test(n))).toEqual([]);
      const inFiles = left.filter((e) => e.parentPath.includes(join(w.folder(), "files")) && readFileSync(join(e.parentPath, e.name), "utf8").includes("SECRET")).map((e) => e.name);
      return { archives: inArchives, files: inFiles };
    };
    const NOWHERE = { archives: [], files: [] };
    const r = repo(1, h, { deny: [".env"] });

    // In a file that may be read: published, and read by someone who is still at it.
    const pushed = h.commit({ "key.txt": SECRET });
    await w.look(r);
    const located = await w.lib.locate(source(r));
    if (!located.ok) throw new Error(located.why);
    const slow = gate();
    const reading = w.lib.reads(source(r), located.at, async () => {
      slow.reached();
      await slow.opened;
    });
    await slow.arrived;
    const [open] = archives(w);
    expect(await where()).toEqual({ archives: [open], files: ["key.txt"] });

    // Written again, the same rules: only in a file left out. The version before keeps its own.
    h.sh("reset", "-q", "--hard", h.first);
    h.commit({ ".env": SECRET });
    await w.look(r);
    expect(await where()).toEqual({ archives: [open], files: ["key.txt"] });
    h.commit({ "b.txt": "b\n" });
    await w.look(r);
    expect(await where()).toEqual({ archives: [open], files: ["key.txt"] });

    // In a file that may be read again, in a copy that fails; gone from the branch before the next look.
    const ready = h.sh("rev-parse", "HEAD");
    h.commit({ "again.txt": SECRET });
    cut = true;
    await w.look(r);
    h.sh("reset", "-q", "--hard", ready);
    await w.look(r);
    expect(await readOf(w, source(r))).toMatchObject({ commit: ready });
    expect(await where()).toEqual({ archives: [open], files: ["key.txt"] });

    // Another project at the address: nothing of it is taken.
    h.sh("checkout", "-q", "--orphan", "other");
    h.commit({ "c.txt": SECRET });
    h.sh("branch", "-q", "-f", "main");
    expect(await w.look(r)).toMatchObject([{ error: "otherHistory", ready: { commit: ready } }]);
    h.sh("checkout", "-q", "-f", "-B", "main", ready);
    await w.look(r);

    // The rules leave that file out too: only whoever began before them still holds what they read.
    const now = { ...r, deny: [".env", "key.txt"] };
    await w.look(now);
    expect(await readOf(w, source(now, { pinnedCommit: pushed }))).toBe("preparing");
    expect((await where()).archives).toEqual([open]);
    expect(await readOf(w, source(now, { pinnedCommit: pushed }))).toMatchObject({ commit: pushed });
    slow.open();
    await reading;
    w.clock.now += 3_600_000;
    await w.look(now);
    expect(await where()).toEqual(NOWHERE);

    // Started again: a request still on its way by the rules of before brings nothing back.
    const { clock } = w;
    w = library({ git: git1, now: () => clock.now }, root);
    await w.lib.clean();
    expect(await readOf(w, source(r, { pinnedCommit: pushed }))).toBe("preparing");
    expect(await where()).toEqual(NOWHERE);
    expect(await readOf(w, source(now))).toMatchObject({ commit: ready });

    // The branch goes on, and a day passes.
    const last = h.commit({ "b.txt": "more\n" });
    clock.now += KEEP_MS + 1;
    await w.look(now);
    expect(await readOf(w, source(now))).toMatchObject({ commit: last });
    expect(await readOf(w, source(now, { pinnedCommit: pushed }))).toBe("commitGone");
    expect(await where()).toEqual(NOWHERE);
    expect(archives(w)).toHaveLength(1);
  });

  it("drops the history of a version left behind to make room, and makes it again for whoever still reads it", async () => {
    const h = host();
    let over = false;
    const w = library({ maxBytes: 50 * MB, sizeOf: async (dir) => (over && dir.endsWith("code") ? 60 * MB : 1024) });
    const r = repo(1, h, { deny: [".env"] });
    const pushed = h.commit({ "key.txt": SECRET });
    const blob = h.sh("rev-parse", "HEAD:key.txt");
    await w.look(r);
    await readOf(w, source(r));
    h.sh("reset", "-q", "--hard", h.first);
    h.commit({ "a.txt": "two\n" });
    over = true;
    await w.look(r);
    expect(archives(w)).toHaveLength(1);
    over = false;
    const pinned = source(r, { pinnedCommit: pushed });
    expect(await readOf(w, pinned)).toBe("preparing");
    await w.lib.settled();
    expect(await holds(w, pinned, blob)).toBe(true);
    expect(archives(w)).toHaveLength(2);
  });

  it("makes the files of a version again that went to make room, for whoever still reads it", async () => {
    const h = host();
    let over = false;
    const w = library({ maxBytes: 50 * MB, sizeOf: async (dir) => (over && dir.endsWith("code") ? 60 * MB : 1024) });
    const r = repo(1, h);
    await w.look(r);
    await readOf(w, source(r));
    h.commit({ "a.txt": "two\n" });
    over = true;
    await w.look(r);
    expect(readdirSync(join(w.folder(), "files"))).toHaveLength(1);
    over = false;
    const pinned = source(r, { pinnedCommit: h.first });
    expect(await readOf(w, pinned)).toBe("preparing");
    await w.lib.settled();
    expect(await readOf(w, pinned)).toMatchObject({ commit: h.first, text: "one\n" });
  });

  it("reads all the same when the reading can't be written down", async () => {
    const h = host();
    const w = library();
    await w.look(repo(1, h));
    writeFileSync(join(w.folder(), "used"), "a file where the folder should be");
    expect(await readOf(w, source(repo(1, h)))).toMatchObject({ commit: h.first });
    await w.lib.settled();
    expect(await readOf(w, source(repo(1, h)))).toMatchObject({ commit: h.first });
  });

  it("stops a fetch that takes more than it may, and leaves nothing of it", async () => {
    const h = host();
    const root = join(base, "root-watched");
    const real = createGit({ root, protocol: "file" });
    let look: () => void = () => undefined;
    let stopped = false;
    const w = library(
      {
        maxRepoBytes: 10 * MB,
        sizeOf: async (dir) => (dir.endsWith("repo.git") && existsSync(dir) ? 11 * MB : 0),
        watch: (fn) => ((look = fn), () => (stopped = true)),
        git: {
          ...real,
          // A fetch that never ends by itself, once the history is there.
          fetchHistory: async (r, dir, branch, ms, signal) => {
            await real.fetchHistory(r, dir, branch, ms);
            writeFileSync(join(dir, "objects/pack/tmp_pack_half"), "");
            return new Promise((_, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason as Error));
              look();
            });
          },
        },
      },
      root,
    );
    expect(await w.look(repo(1, h))).toMatchObject([{ error: "tooBig", ready: null }]);
    expect(stopped).toBe(true);
    expect(existsSync(join(w.folder(), "repo.git"))).toBe(false);
  });

  it("refuses a copy that would not fit before writing it, all of its peak counted", async () => {
    const h = host();
    h.commit({ "big.bin": Buffer.alloc(3 * MB) });
    const w = library({ maxRepoBytes: 2 * MB });
    expect(await w.look(repo(1, h))).toMatchObject([{ error: "tooBig", ready: null }]);
    expect(readdirSync(join(w.folder(), "files"))).toEqual([]);
    expect(existsSync(join(w.folder(), "repo.git"))).toBe(false);
  });

  it("makes an archive in too many pieces again beside it, whoever reads the one before undisturbed", async () => {
    const h = host();
    const w = library();
    const r = repo(1, h);
    await w.look(r);
    const at = await w.lib.locate(source(r));
    if (!at.ok) throw new Error(at.why);
    const [before] = readdirSync(join(w.folder(), "archive"));
    for (let i = 0; i <= PACKS_MAX; i++) writeFileSync(join(w.folder(), "archive", before, `objects/pack/pack-${i}.pack`), "");
    const next = h.commit({ "a.txt": "two\n" });
    await w.lib.reads(source(r), at.at, async (place) => {
      await w.look(r);
      expect(git(place.archive, "log", "--format=%s", h.first)).toBe("first");
      expect(readdirSync(join(w.folder(), "archive"))).toHaveLength(2);
    });
    expect(await readOf(w, source(r))).toMatchObject({ commit: next });
    w.clock.now += 3_600_000;
    await w.look(r);
    expect(readdirSync(join(w.folder(), "archive"))).not.toContain(before);
    expect(readdirSync(join(w.folder(), "archive"))).toHaveLength(1);
  });

  it("is what it was after the runner starts again", async () => {
    const h = host();
    const before = library();
    const r = repo(1, h, { sourceVersion: 3 });
    await before.lib.sync({ keep: [{ id: 1, url: r.url, sourceVersion: 3 }], repos: [r], now: [] });
    await before.lib.settled();
    const after = library({}, before.root);
    await after.lib.clean();
    expect((await after.lib.state()).repos).toMatchObject([{ id: 1, folder: source(r).key, ready: { commit: h.first } }]);
    expect(await readOf(after, source(r))).toMatchObject({ commit: h.first });
    // The same row and address under another version is another project's copy.
    expect(await readOf(after, source({ ...r, sourceVersion: 4 }))).toBe("preparing");
  });

  it("removes the mirrors of a runner from before 0.3.7", async () => {
    const before = library();
    mkdirSync(join(before.root, "mirrors", "1.git"), { recursive: true });
    writeFileSync(join(before.root, "mirrors", "1.git", "HEAD"), "ref: refs/heads/main\n");
    await before.lib.clean();
    await before.lib.settled();
    expect(existsSync(join(before.root, "mirrors"))).toBe(false);
  });
});
