import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseCodeCall, rulesIdOf, sourceKeyOf, type CodeCallName } from "../tools";
import { refsOf } from "./archive";
import { proveArchive, RULES_TWO } from "./archiveProof";
import { createCodeTools } from "./codeTools";
import { compose, PAGE } from "./compose";
import { createGit } from "./git";
import { aliasOf, merged, nameOf, searchOf, withoutEmails, written } from "./history";
import { read } from "./files";
import { NOTHING_MISSING } from "./found";
import { createLibrary, type Place } from "./library";
import { CORES, searchCacheOn } from "./machine";
import { modulesOf, submoduleRemote } from "./missing";
import type { Linked, ReadSource, SyncRepo } from "./protocol";
import { createReadings } from "./readings";
import { gitIn, HOST_KEY } from "./gitSim";

// The tools over real git and ripgrep, through the copies and the readings as the runner has them.
const base = mkdtempSync(join(tmpdir(), "ikl-code-tools-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
vi.spyOn(console, "warn").mockImplementation(() => undefined);
const GB = 1024 ** 3;

/** A repository on its host, a minute between a commit and the next. */
function host(name: string, startsAt: number) {
  const dir = join(base, name);
  mkdirSync(dir);
  let minute = startsAt;
  let who = { name: "Ada Byron", email: "ada@example.com" };
  const sh = (...args: string[]) => {
    const date = `2026-03-0${1 + Math.floor(minute / 1440)}T${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00Z`;
    return gitIn(dir, args, { ...who, date });
  };
  const put = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (message: string, by = who): string => {
    who = by;
    minute += 10;
    sh("add", "-A");
    sh("commit", "-q", "--allow-empty", "-m", message);
    return sh("rev-parse", "HEAD");
  };
  sh("init", "-q", "-b", "main");
  return { dir, sh, put, commit, move: (a: string, b: string) => renameSync(join(dir, a), join(dir, b)), remove: (p: string) => rmSync(join(dir, p), { recursive: true }) };
}
type Repo = { id: number; folder: string; url: string; deny: readonly string[]; remote?: { host: string; path: string } };

const git = createGit({ root: join(base, "root"), protocol: "file" });
const library = createLibrary({ root: join(base, "root"), git, maxBytes: 20 * GB, freeBytes: async () => 100 * GB });
const tools = createCodeTools();
const readings = createReadings({ locate: library.locate, run: (u, signal) => library.reads(u.source, u.at, (place) => tools.run(place, u.call, signal)), compose: (c, results, about) => tools.compose(c, results, about), weight: (c) => tools.weight(c), holdMs: 100_000 });

async function copied(...repos: Repo[]): Promise<void> {
  const all = repos.map((r): SyncRepo => ({ id: r.id, url: r.url, host: "git.example.it", ip: "10.0.0.7", port: 22, hostKey: HOST_KEY, privateKey: "unused over file://", branch: "main", deny: [...r.deny], print: "p" }));
  await library.sync({ keep: all.map((r) => ({ id: r.id, url: r.url })), repos: all, now: all.map((r) => r.id) });
  await library.settled();
}
const sourceOf = (r: Repo): ReadSource => ({ key: sourceKeyOf({ id: r.id, url: r.url, sourceVersion: 1 }), folder: r.folder, aliases: [], pinnedCommit: null, deny: [...r.deny], rulesId: rulesIdOf(r.deny), remote: r.remote ?? null });

let shop: Repo;
let lib: Repo;
const at: Record<string, string> = {};
const linked: Linked[] = [{ folder: "lib", host: "git.example.it", path: "acme/lib" }];

/** What a tool answers, over these repositories (all of them, unless one is asked), whole. */
async function ask(tool: CodeCallName, args: unknown, over: readonly Repo[] = [shop, lib], every = over.length > 1): Promise<{ text: string; error: boolean }> {
  const call = parseCodeCall(tool, args);
  if (!call.ok) throw new Error(call.error);
  const a = await readings.start({ reader: "r".repeat(32), sources: over.map(sourceOf), every, linked }, call.call);
  if (a.status !== "done" || a.parts > 1) throw new Error(JSON.stringify(a).slice(0, 500));
  return a;
}
const run = async (command: string, over?: readonly Repo[]) => (await ask("git", { command }, over ?? [shop])).text;
/** Without the notes after it. */
const body = (text: string) => text.split("\n\n[")[0];

beforeAll(async () => {
  const other = host("lib", 5);
  other.put("src/util.ts", "export const util = 1;\n");
  at.lib1 = other.commit("util, the first");
  other.put("src/util.ts", "export const util = 2;\n");
  at.lib2 = other.commit("util, again", { name: "Bob", email: "bob@example.com" });

  const h = host("shop", 0);
  h.put("src/app.ts", "export const one = 1;\nexport function main() {\n  return one;\n}\n");
  h.put("src/latin.txt", Buffer.from("attivit\xe0 uno\nplain\n", "latin1"));
  h.put(".env", "TOKEN=SECRET_ONE\n");
  h.put("docs/a b.md", "a page\nwith two needles needle\nneedle\nend\n");
  h.put("logo.bin", Buffer.from([1, 0, 2, 110, 101, 101, 100, 108, 101, 0]));
  h.put("empty.txt", "");
  h.put("wide.txt", Buffer.from("\ufeffwide needle\r\n", "utf16le"));
  at.one = h.commit("first\n\nmail ada@example.com about it\nCo-authored-by: Bob Roe <bob@example.com>\nuses node@18.0.0 and git@git.example.it:acme/lib.git");
  h.put("src/utf.txt", "attività due\n");
  h.put("src/app.ts", "export const one = 2;\nexport function main() {\n  return one;\n}\n// owner: ops@example.com\n");
  at.two = h.commit("second, APP-7", { name: "CORP\\bob", email: "bob@example.com" });
  h.move("src/app.ts", "src/main.ts");
  h.put(".env", "TOKEN=SECRET_TWO\n");
  at.three = h.commit("app renamed", { name: "ada@example.com", email: "ada@example.com" });
  h.put(".gitmodules", '[submodule "common"]\n\tpath = common\n\turl = ../lib.git\n[submodule "far"]\n\tpath = vendor/far\n\turl = git@elsewhere.example:x/hidden-name.git\n');
  h.put(".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n");
  h.put("art.psd", `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12345\n`);
  symlinkSync("src/main.ts", join(h.dir, "link.ts"));
  h.sh("add", "-A");
  h.sh("update-index", "--add", "--cacheinfo", `160000,${at.lib1},common`);
  h.sh("update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},vendor/far`);
  h.sh("commit", "-q", "-m", "links");
  at.four = h.sh("rev-parse", "HEAD");
  at.envBlob = h.sh("rev-parse", `${at.one}:.env`);
  at.tree = h.sh("rev-parse", `${at.one}:src`);
  shop = { id: 1, folder: "shop", url: "file://" + h.dir, deny: [], remote: { host: "git.example.it", path: "acme/shop" } };
  lib = { id: 2, folder: "lib", url: "file://" + other.dir, deny: [], remote: linked[0] && { host: linked[0].host, path: linked[0].path } };
  await copied(shop, lib);
}, 60_000);

// Real processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("files", { timeout: 60_000 }, () => {
  it("glob over every repository, a page at a time, each page saying how to go on", async () => {
    const all = await ask("glob", { pattern: "**/*.ts" });
    expect(body(all.text)).toBe("/inkledger/lib/src/util.ts\n/inkledger/shop/src/main.ts");
    const page = await ask("glob", { pattern: "src/*", limit: 2, offset: 1 });
    expect(page.text).toMatch(/^\/inkledger\/shop\/src\/latin\.txt\n\/inkledger\/shop\/src\/main\.ts\n\n\[files 2-3 of 4: offset 3 for the next ones\]/);
    expect(body((await ask("glob", { pattern: "/inkledger/sh*/src/*.txt" })).text)).toBe("/inkledger/shop/src/latin.txt\n/inkledger/shop/src/utf.txt");
    expect(body((await ask("glob", { pattern: "*.ts", path: "/inkledger/shop/src" }, [shop])).text)).toBe("/inkledger/shop/src/main.ts");
  });

  it("an answer with nothing in it says where it looked and what it didn't go through", async () => {
    const { text, error } = await ask("grep", { pattern: "nowhere at all" });
    expect(error).toBe(false);
    expect(text).toContain("Nothing found in /inkledger/lib, /inkledger/shop, at the versions read.");
    expect(text).toContain(`/inkledger/shop/common (a submodule at commit ${at.lib1.slice(0, 12)}: it is /inkledger/lib, readable by itself (at its own version))`);
    expect(text).toContain(`/inkledger/shop/vendor/far (a submodule at commit cccccccccccc: its repository is not assigned here)`);
    expect(text).not.toContain("hidden-name");
    expect(text).toContain("symbolic links, not followed: /inkledger/shop/link.ts -> src/main.ts");
    expect(text).toContain("only their pointers are here: /inkledger/shop/art.psd");
    expect(text).toContain("1 file of /inkledger/shop never read here");
  });

  it("grep: files, counts, lines; accents whatever the file was written in", async () => {
    expect(body((await ask("grep", { pattern: "attività" })).text)).toBe("/inkledger/shop/src/latin.txt\n/inkledger/shop/src/utf.txt");
    expect((await ask("grep", { pattern: "needle", output_mode: "count" })).text).toMatch(/^\/inkledger\/shop\/docs\/a b\.md:2\n/);
    const lines = await ask("grep", { pattern: "needle", output_mode: "content", "-C": 1 });
    expect(lines.text).toContain("/inkledger/shop/docs/a b.md\n1-a page\n2:with two needles needle\n3:needle\n4-end");
    expect(lines.text).toContain("/inkledger/shop/logo.bin\n(not a text file: it has a match, its lines aren't shown)");
    expect(lines.text).toContain("wide.txt\n1:wide needle");
  });

  it("grep: a page of lines over all, none cut however long", async () => {
    const page = await ask("grep", { pattern: "util|one|main", output_mode: "content", head_limit: 2, offset: 1 });
    expect(body(page.text)).toBe("/inkledger/shop/src/main.ts\n1:export const one = 2;\n2:export function main() {");
    expect(page.text).toContain("[matching lines 2-3 of 4: offset 3 for the next ones]");
    const last = await ask("grep", { pattern: "util|one|main", output_mode: "content", head_limit: 5, offset: 3 });
    expect(body(last.text)).toBe("/inkledger/shop/src/main.ts\n3:  return one;");
  });

  it("grep: several lines as one match, a pattern that isn't one, a glob written whole", async () => {
    expect((await ask("grep", { pattern: "main\\(\\) \\{\\n  return", multiline: true, output_mode: "content" })).text).toContain("2:export function main() {\n3:  return one;");
    expect(await ask("grep", { pattern: "(" })).toMatchObject({ error: true, text: expect.stringContaining("the search could not run") });
    expect(body((await ask("grep", { pattern: "one", glob: "/inkledger/shop/src/*.ts" })).text)).toBe("/inkledger/shop/src/main.ts");
  });

  it("read: files of several repositories in the order asked, each saying what it is", async () => {
    const { text } = await ask("read", { files: [{ file_path: "/inkledger/shop/src/main.ts", offset: 2, limit: 2 }, { file_path: "/inkledger/lib/src/util.ts" }, { file_path: "/inkledger/shop/empty.txt" }, { file_path: "/inkledger/shop/art.psd" }, { file_path: "/inkledger/shop/wide.txt" }] }, [shop, lib], false);
    expect(text).toMatch(/^\/inkledger\/shop\/src\/main\.ts \(lines 2-3 of 5\)\n2\texport function main\(\) \{\n3\t {2}return one;\n\n\/inkledger\/lib\/src\/util\.ts \(lines 1-1 of 1\)\n1\t/);
    expect(text).toContain("/inkledger/shop/empty.txt (an empty file)");
    expect(text).toContain("art.psd (lines 1-3 of 3: a Git LFS pointer");
    expect(text).toContain("1\twide needle");
  });

  it.each([
    ["/inkledger/shop/.env", "never read here, by the rules code_sources shows, so this doesn't say whether there is or ever was one"],
    ["/inkledger/shop/no/such.p12", "doesn't say whether there is or ever was one"],
    ["/inkledger/shop/none.txt", "not there, or never read here"],
    ["/inkledger/shop/../../etc/passwd", 'without ".."'],
    ["/inkledger/shop/logo.bin", "not a text file (10 bytes)"],
    ["/inkledger/shop/link.ts", "a symbolic link to src/main.ts"],
    ["/inkledger/shop/common/src/util.ts", "/inkledger/shop/common is a submodule at commit"],
    ["/inkledger/shop/vendor/far", "its repository is not assigned here"],
  ])("read %s: why not", async (file_path, why) => {
    const a = await ask("read", { file_path }, [shop]);
    expect(a).toMatchObject({ error: true, text: expect.stringContaining(why) });
    if (!file_path.includes("..")) expect(a.text).toContain("/inkledger/shop/");
  });

  it("a file past what one answer may be is read in pieces, never whole in memory", async () => {
    const files = join(base, "large");
    mkdirSync(files);
    writeFileSync(join(files, "big.txt"), `${"x".repeat(99)}\n`.repeat(400_000));
    const place = { files, notUtf8: async () => undefined, denied: () => false } as unknown as Place;
    const big = async (f: object) => {
      const found = await read(place, { files: [{ file_path: "big.txt", ...f }] }, NOTHING_MISSING, new AbortController().signal);
      if (found.kind !== "read") throw new Error(found.kind);
      return { error: found.files[0].error, text: found.files[0].text((rel) => rel) };
    };
    expect(await big({})).toMatchObject({ error: true, text: expect.stringContaining("read it in pieces, with offset and limit") });
    expect(await big({ offset: 399_999 })).toEqual({ error: false, text: `big.txt (lines 399999-400000 of 400000)\n399999\t${"x".repeat(99)}\n400000\t${"x".repeat(99)}` });
  });

  it("read a folder, and the root", async () => {
    const { text } = await ask("read", { file_path: "/inkledger/shop" }, [shop]);
    expect(text).toMatch(/^\/inkledger\/shop\/ \(a folder\)\ncommon\/ \(a submodule/);
    expect(text).not.toContain(".env");
    expect((await ask("read", { file_path: "/inkledger" })).text).toBe("/inkledger (the repositories)\nlib/\nshop/");
  });
});

describe("history", { timeout: 60_000 }, () => {
  it("one history of every repository, the latest first, its page over all", async () => {
    const all = await run("log --format='%s'", [shop, lib]);
    expect(body(all).split("\n")).toEqual(["/inkledger/shop  links", "/inkledger/shop  app renamed", "/inkledger/lib  util, again", "/inkledger/shop  second, APP-7", "/inkledger/lib  util, the first", "/inkledger/shop  first"]);
    expect(body(await run("log -n 2 --skip 1 --format=%s", [shop, lib]))).toBe("/inkledger/shop  app renamed\n/inkledger/lib  util, again");
    expect(body(await run("log -n 2 --reverse --format=%s", [shop, lib]))).toBe("/inkledger/shop  app renamed\n/inkledger/shop  links");
    expect(body(await run("log --max-parents=0 --format=%s", [shop, lib]))).toBe("/inkledger/lib  util, the first\n/inkledger/shop  first");
    const every = await run("log --all --format=%s", [shop, lib]);
    expect(body(every)).toBe(body(all));
    expect(every.match(/one branch of each repository is kept here/g)).toHaveLength(2);
    expect(body(await run("shortlog -sn", [shop, lib]))).toBe("     2\tAda Byron\n     2\tada\n     1\tBob\n     1\tCORP\\bob");
  });

  it("a | in --grep without -E is an ordinary character, and said to be", async () => {
    const note = "without -E a | in --grep is an ordinary character";
    expect(await run("log --grep=node|nowhere --oneline")).toContain(note);
    for (const line of ["log -E --grep=node|nowhere --oneline", "log --grep='node\\|nowhere' --oneline"]) {
      const text = await run(line);
      expect(text).not.toContain(note);
      expect(text).not.toContain("Nothing found");
    }
    for (const line of ["log -F --grep='a|b'", "log --grep=node"]) expect(await run(line)).not.toContain(note);
  });

  it("a name stays as it is, an address never leaves: in heads, messages, trailers; a file's own lines do", async () => {
    const text = await run(`show ${at.one} --stat`);
    expect(text).toContain("Author: Ada Byron\n");
    expect(text).toContain("Co-authored-by: Bob Roe\n");
    expect(text).toContain("mail (email) about it");
    expect(text).toContain("uses node@18.0.0 and git@git.example.it:acme/lib.git");
    for (const f of ["full", "fuller", "short", "oneline", "reference", "'%an|%cn|%aN|%B'"]) expect(await run(`log --format=${f}`)).not.toContain("example.com");
    expect(body(await run(`log -n 1 --format=%an ${at.two}`))).toBe("CORP\\bob");
    expect(await run(`show ${at.two}`)).toContain("+// owner: ops@example.com");
    // Nor can one be looked for by the commits it finds.
    const byAddress = await run("log --grep=ada@example --oneline");
    expect(byAddress).toContain("Nothing found");
    expect(byAddress).toContain("email addresses in commit messages are never shown, so not searched either");
    // One left out for that is said, also when what was asked doesn't look like an address, and when others are found.
    for (const command of ["log --grep=example --oneline", "shortlog --grep=example", "log --grep=example --grep=APP --oneline"]) expect(await run(command)).toContain("email addresses in commit messages are never shown, so not searched either");
    // An author is found by it, as git does, and it isn't shown.
    for (const by of ["bob@example.com", "'<bob'"])
      for (const command of [`log --author=${by} --format='%s|%an|%B'`, `log --author=${by} -s`, `log --author=${by} --format=fuller`, `shortlog --author=${by}`]) {
        const found = await run(command);
        expect(found).toContain("second, APP-7");
        expect(found).toContain("CORP\\bob");
        expect(found).not.toContain("example.com");
      }
    expect(body(await run("shortlog -s --author=bob@example.com", [shop, lib]))).toBe("     1\tBob\n     1\tCORP\\bob");
    expect(body(await run("log --grep='about it' --format=%s"))).toBe("first");
    expect(await run("shortlog")).not.toContain("example.com");
  });

  it("changes shown whole, each line in its own encoding, what is never read by its placeholder", async () => {
    const text = await run(`show ${at.one}`);
    expect(text).toContain("+attività uno");
    expect(text).toContain("[ikl-excluded:");
    expect(text).toContain("stands for a content never read here");
    expect(text).not.toContain("SECRET");
    expect(await run(`show ${at.one}:src/latin.txt`)).toContain("attività uno");
    expect(await run(`blame ${at.one} -- src/latin.txt`)).toContain("1\tattività uno");
  });

  it.each(["log --format=%s -- .env", "log --format=%s .env"])("which commits touched a file never read, names and dates alone: %s", async (command) => {
    const text = await run(command);
    expect(body(text).split("\n")).toContain("first");
    expect(text).toMatch(/contents? (is|are) never read here/);
    expect(text).not.toContain("SECRET");
  });

  it("a name never read that no commit has: said, after looking at the whole history", async () => {
    expect(await run("log --name-status -- '*.p12'")).toMatch(/Nothing found[^]*looked at the whole history/);
    expect(await run("log --name-status --format=%s -- .env")).toMatch(/first\n+A\t.*\.env/);
    expect(body(await run("shortlog -s -- .env"))).toMatch(/\d+\t/);
  });

  it("-S with an accent finds it in either encoding, in the history's order", async () => {
    expect(body(await run("log -S attività --format=%s"))).toBe("second, APP-7\nfirst");
    expect(body(await run("log -G 'attività?' --format=%s -- src"))).toBe("second, APP-7\nfirst");
    expect(await ask("git", { command: "log -G attività" }, [shop])).toMatchObject({ error: true, text: expect.stringContaining('add a file or a folder after "--"') });
    expect(await run("log -S SECRET_ONE")).toMatch(/Nothing found.*\n\n.*contents? of this history (is|are) never read here/s);
  });

  it("case counts, unless -i", async () => {
    expect(await run("log --grep=app-7 --oneline")).toContain("Nothing found");
    expect(body(await run("log --grep=app-7 -i --format=%s"))).toBe("second, APP-7");
  });

  it("follows a file through its renames, and a range of its lines", async () => {
    expect(body(await run("log --follow --format=%s -- src/main.ts"))).toBe("app renamed\nsecond, APP-7\nfirst");
    expect(body(await run("log --format=%s -- src/main.ts"))).toBe("app renamed");
    expect(body(await run("log -s --format=%s -L1,1:src/main.ts"))).toBe("second, APP-7\nfirst");
    const blame = await run("blame -L 1,2 -- src/main.ts");
    expect(blame).toContain(`${at.two.slice(0, 12)}  2026-03-01  CORP\\bob  (src/app.ts)\n1\texport const one = 2;`);
  });

  it.each([
    ["HEAD~3..HEAD", ["links", "app renamed", "second, APP-7"]],
    ["main~2", ["second, APP-7", "first"]],
    ["HEAD^^", ["second, APP-7", "first"]],
    ["^HEAD~1 HEAD", ["links"]],
    ["HEAD~1...HEAD", ["links"]],
    ["..", null],
  ])("log %s", async (revs, subjects) => {
    const text = await run(`log --format=%s ${revs}`);
    if (subjects) expect(body(text).split("\n")).toEqual(subjects);
    else expect(text).toContain("Nothing found");
  });

  it("diff: two versions, one with the version read, two files", async () => {
    expect(await run(`diff ${at.one} ${at.two} -- src/app.ts`)).toContain("-export const one = 1;\n+export const one = 2;");
    expect(await run("diff --stat HEAD~2")).toMatch(/compared with the version read/);
    expect(await run(`diff ${at.one}:src/app.ts HEAD:src/main.ts`)).toContain("+// owner: ops@example.com");
    expect(await run("diff HEAD HEAD")).toBe("(no difference)");
  });

  it.each([
    [() => `show ${at.envBlob}`, "not a commit"],
    [() => `show ${at.tree}`, "not a commit"],
    [() => `show ${at.one}:src`, "a folder"],
    [() => `show ${at.one}:`, "a folder"],
    [() => `show ${at.one}:.env`, "never read here"],
    [() => `diff ${at.one}:.env ${at.one}:src/app.ts`, "never read here"],
    [() => `blame ${at.one} -- .env`, "never read here"],
    ...["-p", "--stat", "--numstat", "-U0", "--cc", "-S x", "-G x", "--follow", "--name-status -p"].map((o): [() => string, string] => [() => `log ${o} -- .env`, "never read here"]),
    [() => `show --name-status ${at.one} -- .env`, "never read here"],
    [() => "log -L1,1:.env", "never read here"],
    [() => "log -- ':(top).env'", "plain paths"],
    [() => "log -- ':!src'", "plain paths"],
    [() => "log -- ../x", 'without ".."'],
    [() => "show :/first", "plain paths"],
    [() => "show 'HEAD^{/first}'", "neither a revision"],
    [() => "show 'HEAD@{1}'", "neither a revision"],
    [() => "log refs/inkledger/tip", "neither a revision"],
    [() => "log other-branch", "no other branch and no tag"],
    [() => `show ${"d".repeat(40)}`, "not a commit"],
    [() => `log ${"0".repeat(40)}`, "not a commit"],
    [() => "log -- /inkledger/lib/src", "in another repository"],
    [() => "diff", "say which commits"],
    [() => "blame src", "not a file"],
    [() => "log --follow", "one file"],
  ])("refused, and why: %s", async (command, why) => {
    const a = await ask("git", { command: command() }, [shop]);
    expect(a).toMatchObject({ error: true, text: expect.stringContaining(why) });
    expect(a.text).not.toContain(base);
  });

  it("a wildcard never brings out what is left out", async () => {
    const text = await run("log -p -- '*env*' '.e?v'");
    expect(text).not.toContain("SECRET");
  });

  it("a repository that can't do it doesn't hide the others", async () => {
    const { text, error } = await ask("git", { command: "log --format=%s -- src/util.ts" });
    expect(error).toBe(false);
    expect(text).toContain("/inkledger/lib  util, again");
    expect(await run("log --format=%s src/util.ts", [shop, lib])).toContain("not in this answer: /inkledger/shop: src/util.ts: neither a revision nor a path");
    expect((await ask("git", { command: "log --graph" })).text.match(/not used here/g)).toHaveLength(1);
  });
});

it("a long page of a history says that it is one before anything else: its end may never be seen", () => {
  const commits = Array.from({ length: PAGE + 1 }, (_, i) => ({ at: PAGE - i, head: `commit number ${i}`, body: "" }));
  const found = { kind: "commits", commits, more: true, page: { skip: 0, limit: null }, reverse: false, short: true, notes: [], missing: NOTHING_MISSING };
  const parts = [{ unit: { source: { folder: "shop" } }, result: { text: "", error: false, found } }] as unknown as Parameters<typeof compose>[1];
  const { text } = compose({ tool: "git", args: { command: "log --oneline" } }, parts, { every: false, linked: [] });
  const note = `[commits 1-${PAGE}, the latest first; there are more: --skip=${PAGE} for the next ones, or -n for as many as you want]`;
  expect(text.startsWith(`${note}\n\ncommit number 0\n`)).toBe(true);
  expect(text.endsWith(`commit number ${PAGE - 1}\n\n${note}`)).toBe(true);
});

it("a folder left out is left out whichever way its accent is written there", { timeout: 60_000 }, async () => {
  const h = host("accents", 0);
  h.put("a.txt", "x\n");
  h.commit("one");
  h.put("tmp", "APART_SECRET\n");
  const blob = h.sh("hash-object", "-w", "tmp");
  h.remove("tmp");
  // Written apart, as a disk may have given it to git.
  h.sh("-c", "core.precomposeunicode=false", "update-index", "--add", "--cacheinfo", `100644,${blob},donne\u0301es/x.txt`);
  h.sh("commit", "-q", "-m", "two");
  const accents: Repo = { id: 9, folder: "accents", url: "file://" + h.dir, deny: ["donn\u00e9es/**"] };
  // With the others: a copy not named is no longer kept.
  await copied(shop, lib, accents);
  expect((await ask("grep", { pattern: "APART_SECRET", output_mode: "content" }, [accents])).text).toContain("Nothing found");
  const log = (await ask("git", { command: "log -p" }, [accents])).text;
  expect(log).toContain("two");
  expect(log).not.toContain("APART_SECRET");
});

// A copy is all in UTF-8: an answer that depends on it says how the files are in the repository.
describe("how the files are written in the repository", { timeout: 60_000 }, () => {
  let mixed: Repo;
  beforeAll(async () => {
    const h = host("mixed", 0);
    h.put("old/a.txt", Buffer.from("citt\xe0, citt\xe0\r\nplain\r\n", "latin1"));
    h.put("old/b.txt", Buffer.from("perch\xe9 citt\xe0\n", "latin1"));
    h.put("new.txt", "città\nplain\n");
    // Not text, with those bytes in it by chance.
    h.put("logo.png", Buffer.concat([Buffer.from([0x89, 0, 1]), Buffer.from("\ncittà\n")]));
    h.commit("one");
    mixed = { id: 12, folder: "mixed", url: "file://" + h.dir, deny: [] };
    await copied(shop, lib, mixed);
  });
  const grep = async (args: Record<string, unknown>) => (await ask("grep", args, [mixed])).text;

  it("grep for an accent says it, whatever part is shown", async () => {
    const note = "[files are searched here as UTF-8, whatever they are in the repository. There, of these 4 files: 2 in Windows-1252 (Latin-1), 1 in UTF-8, 1 in neither (UTF-16, not text, or over 100 MB)]";
    for (const more of [{}, { output_mode: "count" }, { output_mode: "content" }, { output_mode: "content", head_limit: 1 }]) expect(await grep({ pattern: "città", ...more })).toContain(note);
    expect(await grep({ pattern: "citt\\xe0" })).toContain(note);
    expect(await grep({ pattern: "perché", path: "/inkledger/mixed/old" })).toContain("of these 1 file: 1 in Windows-1252 (Latin-1)]");
  });
  it("an empty answer to a search for bytes says that bytes aren't looked for", async () => {
    const text = await grep({ pattern: "citt(?-u:\\xe0)" });
    expect(text).toContain("Nothing found");
    expect(text).toContain("a byte of another encoding isn't");
  });
  it("nothing of it where it makes no difference", async () => expect(await grep({ pattern: "plain", output_mode: "content" })).not.toContain("UTF-8"));
  it("read says it of the file", async () => {
    const { text } = await ask("read", { files: [{ file_path: "/inkledger/mixed/old/a.txt" }, { file_path: "/inkledger/mixed/new.txt" }] }, [mixed]);
    expect(text).toContain("a.txt (lines 1-2 of 2; in Windows-1252 in the repository, shown in UTF-8)");
    expect(text).toContain("new.txt (lines 1-2 of 2)");
  });
  it("-o: only what matches, each on its line, and the lines counted as ever", async () => {
    expect(body(await grep({ pattern: "c\\w+|pl", output_mode: "content", "-o": true, "-C": 1, path: "/inkledger/mixed/old/a.txt" }))).toBe("/inkledger/mixed/old/a.txt\n1:città\n1:città\n2:pl");
    expect(body(await grep({ pattern: "tà\\r?\\npl", output_mode: "content", "-o": true, multiline: true, path: "/inkledger/mixed/new.txt" }))).toBe("/inkledger/mixed/new.txt\n1:tà\npl");
    expect(await grep({ pattern: "citt.", output_mode: "content", "-o": true, "-n": false, head_limit: 1 })).toContain("matching lines 1-1 of 4");
  });
});

// On a checkout a pipe counts; here the answer does.
describe("what a long answer adds up to", { timeout: 60_000 }, () => {
  let many: Repo;
  let big = "";
  beforeAll(async () => {
    const h = host("many", 0);
    h.put("a.txt", "x\n");
    h.put(".env", "TOKEN=LONG_SECRET\nb\nc\nd\n");
    const first = h.commit("start");
    for (let i = 0; i < 24; i++) h.put(`${i < 15 ? "web/src" : "api"}/f${i}.ts`, "needle\nneedle\n");
    h.put("root.ts", "needle\n");
    h.put(".env", "TOKEN=LONG_SECRET\nb\nc\ne\n");
    big = h.commit("many files", { name: "Bob", email: "bob@example.com" });
    for (let i = 0; i < 20; i++) {
      h.put("a.txt", `x${i}\n`);
      h.commit(`step ${i}`, { name: i % 2 ? "Bob" : "Ada Byron", email: "someone@example.com" });
    }
    many = { id: 9, folder: "many", url: "file://" + h.dir, deny: [] };
    at.start = first;
    await copied(shop, lib, many);
  }, 60_000);
  const of = (command: string) => run(command, [many]);

  it.each(["--numstat", "--stat", "--name-only", "--name-status", "-p", ""])("show %s: how many files, and in which folders", async (option) => {
    expect(await of(`show ${option} ${big}`)).toContain("[26 changed files in all (25 .ts, 1 without an extension): web/ 15, api/ 9, in no folder 2]");
  });

  it("diff too, and not when the list was cut", async () => {
    expect(await of(`diff --name-only ${at.start} ${big}`)).toContain("[26 changed files in all (25 .ts, 1 without an extension): web/ 15");
    expect(await of(`show --stat --stat-count=3 ${big}`)).not.toContain("changed files in all");
    expect(await of("show --stat HEAD")).not.toContain("in all");
  });

  it("files found and lines that match, whichever page is shown", async () => {
    const inMany = { path: "/inkledger/many" };
    expect((await ask("glob", { pattern: "**/*.ts", limit: 1, ...inMany }, [many])).text).toContain("[25 files in all (all .ts), in /inkledger/many/: web/ 15, api/ 9, in no folder 1]");
    expect((await ask("grep", { pattern: "needle", head_limit: 1, ...inMany }, [many])).text).toContain("25 files in all");
    expect((await ask("grep", { pattern: "needle", head_limit: 1, output_mode: "content", ...inMany }, [many])).text).toContain("[49 matching lines in 25 files]\n[25 files in all (all .ts), in");
    expect((await ask("grep", { pattern: "needle", head_limit: 1, output_mode: "count", ...inMany }, [many])).text).toContain("[49 matching lines in 25 files]");
  });

  it("of which kinds: said even of a few files, when a page leaves some out", async () => {
    const few = { path: "/inkledger/shop", pattern: "**/*" };
    const all = await ask("glob", few);
    const page = await ask("glob", { ...few, limit: 1 });
    expect(all.text).not.toContain("in all");
    expect(page.text).toMatch(/\[\d+ files in all \(\d+ \.\w+, .*\d+ \.\w+/);
  });

  it("log --oldest: the first commits, and how many there are", async () => {
    expect(await of("log --oldest=1 --format=%s")).toBe("start\n\n[22 commits in all, this is the first]");
    expect(body(await of("log --oldest=2 --format=%s -- a.txt"))).toBe("start\nstep 0");
    expect(await of("log --oldest=2 --format=%s --author=Bob -- a.txt")).toContain("[10 commits in all, these are the first 2, the oldest at the top]");
    expect(await of("log --oldest=1 --format=%s -S needle")).toContain("many files\n\n[1 commit in all, this is the first]");
    expect(await of("log --oldest=1 --name-only --format=%s -- web")).toContain("many files\nweb/src/f0.ts\n");
    expect(await of("log --oldest=1 --format=%s --grep=nobody-wrote-this")).toMatch(/^Nothing found/);
    // Of several repositories, the first of them all.
    const both = await run("log --oldest=1 --format=%s", [many, lib]);
    expect(both).toContain("[24 commits in all, this is the first]");
    await expect(of("log --oldest=1 -n 3")).resolves.toContain("--oldest: by itself");
  });

  it("-n and --reverse: the latest ones, and says so", async () => {
    expect(await of("log -n 1 --reverse --format=%s")).toBe("step 19\n\n[these are the latest 1 the other way round, and there are older ones: the first of all are log --oldest=1]");
    expect(await of("log -n 99 --reverse --format=%s -- a.txt")).not.toContain("--oldest");
  });

  it("rev-list --count: as git's, of one repository or of each", async () => {
    expect(await of("rev-list --count HEAD")).toBe("22");
    expect(await of("rev-list --count --author=Bob HEAD -- a.txt")).toBe("10");
    expect(await of("rev-list --count -n 5 HEAD")).toBe("5");
    expect(await of("rev-list --count HEAD~3..HEAD")).toBe("3");
    expect(body(await of("rev-list --count HEAD -- .env"))).toBe("2");
    expect(await run("rev-list --count HEAD", [many, lib])).toBe("     2\t/inkledger/lib\n    22\t/inkledger/many\n    24\tin all");
    // Nothing is told of an address by a number either.
    expect(body(await run("rev-list --count --grep=ada@example HEAD"))).toBe("0");
  });

  it("commits counted: all of a log, by author, by month", async () => {
    expect(await of("log --oneline")).toContain("[22 commits in all]");
    expect(await of("log --oneline -n 3")).not.toContain("in all");
    expect(await of("shortlog -sn")).toBe("    11\tAda Byron\n    11\tBob\n\n[22 commits in all, 2 authors]");
    expect(body(await of("shortlog -s --group=format:%cd --date=format:%Y-%m"))).toBe("    22\t2026-03");
    expect(await of("shortlog -s --group=format:%ae")).toMatch(/^ {4}22\t\(email\)\n\n\[email addresses are never shown/);
  });

  it("commits a wildcard finds are of several files: said, never taken for one's", async () => {
    const together = "[these commits are of 2 files together, not of one: /inkledger/many/a.txt, /inkledger/many/";
    expect(await of("log --oneline -- '[a.]*[xn][tv]'")).toContain(together);
    expect(await of("rev-list --count HEAD -- '[a.]*[xn][tv]'")).toContain(together);
    expect(await of("shortlog -sn -- '[a.]*[xn][tv]'")).toContain(together);
    // Its own path, one file found, or the files shown: nothing to say.
    for (const command of ["log --oneline -- a.txt", "log --oneline -- 'a.*'", "log --oneline --name-only -- '[a.]*[xn][tv]'"]) expect(await of(command)).not.toContain("together");
    expect(await of("log --oneline -- 'a.*'")).toBe((await of("log --oneline -- a.txt")));
    expect(await of("rev-list --count HEAD -- '*.ts'")).toMatch(/^\d+\n\n\[these commits are of 25 files together, not of one: (?:[^,]+, ){5}…\. For one alone give its path\]$/);
  });

  it("a content left out counts as the line that stands for it: said", async () => {
    for (const command of [`show --numstat ${big}`, `show --shortstat ${big}`, `diff --stat ${at.start} ${big}`, "log --stat"]) expect(await of(command)).toContain("counts as one line in these numbers");
    expect(await of("show --stat HEAD")).not.toContain("counts as one line");
  });

  it("nothing found among some commits is never said of the whole history", async () => {
    for (const command of ["log -S needle HEAD~3..HEAD", "log -S needle --since=2027-01-01", "log -S needle --author=nobody", "log -n 0", "log --oneline HEAD~3..HEAD -- gone.ts"]) {
      const text = await of(command);
      expect(text).toContain("looked only at the commits this command asks for");
      expect(text).not.toMatch(/whole history of|no commit touches it/);
    }
    expect(await of("log -S nowhere-at-all")).toContain("looked at the whole history of main");
    expect(await of("log -S nowhere-at-all HEAD")).toContain("looked at the whole history of main");
  });

  it("every branch, and an old commit: all there is, as git does", async () => {
    expect(await of(`log --all --oneline ${at.start}`)).toContain("[22 commits in all]");
    expect(await of(`rev-list --count --all ${at.start}`)).toMatch(/^22\n/);
  });

  it("blame with its times, on the clock of who wrote it", async () => {
    expect(await of("blame --date=iso -- root.ts")).toMatch(/2026-03-01 00:20:00 \+0000 {2}Bob/);
  });
});

describe("what git is given", () => {
  it("bytes that aren't UTF-8 stay one argument, whatever is in them", { timeout: 60_000 }, () => {
    const dir = join(base, "hostile");
    mkdirSync(dir);
    const sh = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "latin1", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TRACE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    sh(["init", "-q"]);
    for (const text of ["\xe0", "\xe0' --output=x '", '\xe0" --output=x "', "\xe0\\", "\xe0\\'", "\xe0 # ; $(touch x) `touch x`", "\xe0%", "!\xe0", "\xe0\t\\n\\\"", "''\xe0''"]) {
      const file = join(dir, "alias");
      writeFileSync(file, aliasOf("rev-parse", "--sq-quote", Buffer.from(` ${text}`, "latin1")));
      // Told back by git itself: the option and the value came to it as one word.
      writeFileSync(file, aliasOf("rev-parse", "", Buffer.from(text, "latin1")).toString("latin1").replace("rev-parse '", "rev-parse --sq-quote '"), "latin1");
      const said = sh(["-c", `include.path=${file}`, "ikl-search"]).trim();
      expect(said).toBe(`'${text.replaceAll("'", "'\\''").replaceAll("!", "'\\!'")}'`);
    }
  });

  it("a text looked for in the history has the searches' cache, anything else the small one", { timeout: 60_000 }, async () => {
    const started = vi.spyOn(git, "started");
    try {
      const cacheOf = async (command: string) => {
        started.mockClear();
        await run(command);
        // Said after git.ts's own small one, and git takes the last.
        return started.mock.calls.at(-1)?.[1].find((a) => a.startsWith("core.deltaBaseCacheLimit="));
      };
      const search = `core.deltaBaseCacheLimit=${searchCacheOn(CORES)}m`;
      expect([await cacheOf("log -S'needle' --format=%h"), await cacheOf("log -S'attivit\u00e0' --format=%h"), await cacheOf("log -p -n 1")]).toEqual([search, search, undefined]);
    } finally {
      started.mockRestore();
    }
  });

  it("goes through the history once for each way a text may be written", () => {
    const passes = (command: string) => tools.passes?.({ tool: "git", args: { command } });
    expect(["log -S'plain'", "log -S'gi\u00e0'", "log -G'gi\u00e0' -- a.ts", "log -S'\u65e5'", "log -p", "log --none"].map(passes)).toEqual([1, 2, 2, 1, 1, 1]);
    expect(tools.passes?.({ tool: "glob", args: { pattern: "gi\u00e0", offset: 0 } })).toBe(1);
  });

  it("a text as a file may have it", () => {
    expect(written("plain")).toHaveLength(1);
    expect(written("già €").map((b) => b.toString("latin1"))).toEqual(["gi\xc3\xa0 \xe2\x82\xac", "gi\xe0 \x80"]);
    expect(written("日本")).toHaveLength(1);
  });

  it("two lists of one history in one, in its order", () => {
    const c = (hash: string, when: number) => ({ hash, at: when });
    const both = (x: { hash: string; at: number }) => x;
    // "b" is older by its date, but its history puts it before "a".
    expect(merged([c("b", 1), c("a", 5)], [c("n", 9), c("a", 5), c("z", 0)], both).map((x) => x.hash)).toEqual(["n", "b", "a", "z"]);
  });

  it("addresses", () => {
    expect(withoutEmails("by A B <a.b+c@x.example>, x@y.example. a@b @scope/pkg lodash@4.17.1")).toBe("by A B, (email). a@b @scope/pkg lodash@4.17.1");
    expect([nameOf("CORP\\ada"), nameOf("ada@x.example"), nameOf("Ada <ada@x.example>")]).toEqual(["CORP\\ada", "ada", "Ada ada"]);
  });

  it("addresses: the same as when each was looked for from every character", () => {
    const emails = (t: string) => t.replace(/[ \t]*<[^<>\s@]+@[^<>\s]+>/g, "").replace(/(?<![\p{L}\p{N}._%+-])(?!git@)[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}])/gu, "(email)");
    const name = (t: string) => (emails(t) === t ? t : t.replace(/<?([^\s<>@]+)@[^\s<>]+>?/g, "$1"));
    const words = ["Ada", "a.b", "@", "<", ">", " ", "  ", "\t", "\n", "x@y.example", "git@h.example:a/b", "<a@b.example>", "à", ".", "é@è.fr", "1", "-", "@scope/pkg"];
    // Every three of them, one after the other, twice over.
    for (const a of words) for (const b of words) for (const c of words) for (const t of [a + b + c, a + b + c + b + a]) expect([withoutEmails(t), nameOf(t)]).toEqual([emails(t), name(t)]);
  });

  // Where the time grew with the square of the length these took far longer: past the test's own time, not a wait.
  it("a very long run of anything is gone through once", () => {
    const long = 100_000;
    for (const run of [" ", "\t", "a", ".", "<", "@", "a.", "a@", "<a", "a@b."]) {
      const text = `${run.repeat(long)}! x@y.example`;
      expect(withoutEmails(text).endsWith("(email)")).toBe(true);
      expect(nameOf(text).endsWith(" x")).toBe(true);
    }
    expect(() => searchOf({ search: { letter: "G", text: "[".repeat(2_000) + "à".repeat(4_000) } }, ["src"])).not.toThrow();
  });

  it.each([
    ["[à]", true],
    ["[^a-z à]x", true],
    ["a[[b]à", false],
    ["[a]à[b]", false],
    ["[a[à]", true],
    ["à]", false],
    ["[à", false],
  ])("-G %s: an accent in a set, %s", (text, refused) => {
    const search = () => searchOf({ search: { letter: "G", text } }, ["src"]);
    if (refused) expect(search).toThrow("no accent inside [ ]");
    else expect(search()).toHaveLength(2);
  });

  it("where a submodule leads", () => {
    const own = { host: "git.example.it", path: "acme/shop" };
    expect(submoduleRemote("../lib.git", own)).toEqual({ host: "git.example.it", path: "acme/lib" });
    expect(submoduleRemote("../../other/lib", own)).toEqual({ host: "git.example.it", path: "other/lib" });
    expect(submoduleRemote("git@Git.Example.it:acme/lib.git", null)).toEqual({ host: "git.example.it", path: "acme/lib" });
    expect(submoduleRemote("https://git.example.it/acme/lib.git/", null)).toEqual({ host: "git.example.it", path: "acme/lib" });
    expect([submoduleRemote("../lib", null), submoduleRemote("", own)]).toEqual([null, null]);
    expect([...modulesOf('[submodule "a"]\n  url = "u"\n  path = a b\n[submodule "c"]\npath=c\n')]).toEqual([["a b", "u"]]);
  });
});

describe("the repository made to break the archive (archiveProof.ts)", { timeout: 240_000 }, () => {
  it("gives none of its secrets, whatever is asked of the tools", async () => {
    const proof = join(base, "proof");
    expect((await proveArchive(proof)).problems).toEqual([]);
    const src = join(proof, "src");
    const g = (...args: string[]) => execFileSync("git", args, { cwd: src, encoding: "utf8" }).trim();
    const hard: Repo = { id: 3, folder: "hard", url: "file://" + src, deny: RULES_TWO };
    await copied(shop, lib, hard);
    const commits = g("rev-list", "HEAD").split("\n");
    const first = commits[commits.length - 1];
    const hidden = [".env", "config/secrets/big.txt", "docs/plan.txt"].map((p) => g("rev-parse", `${first}:${p}`));
    const paths = [".env", "vault", "prod.pem", "config/secrets/big.txt", "config/secrets", "config", "docs/plan.txt", "docs", "place", "place/.env", "src/app.ts", "src/big.txt", "latin.txt", "'*'", "'**/secrets/**'", "'[.]env'", "'?env'"];
    const commands = [
      ...["-p", "-p -m", "-p -c", "-p --cc", "-p -U99", "-p -W", "-p --word-diff", "-p --word-diff=porcelain", "-p --no-renames", "-p -M10% -C10%", "-p --reverse", "-p --first-parent", "--stat -p", "--name-status", "--numstat", "--summary", "-S SECRET -p", "-G SECRET -p", "-G 'SECRET.*' -p", "--grep=SECRET -p", "--diff-filter=ADMR -p", "-L1,1:src/app.ts", "-L1,9:src/big.txt"].map((o) => `log ${o}`),
      ...paths.flatMap((p) => [`log -p -- ${p}`, `log -p --follow -- ${p}`, `show ${first} -- ${p}`, `diff ${first} HEAD -- ${p}`, `blame ${first} -- ${p}`, `blame -C -C -C -- ${p}`, `show ${first}:${p}`, `diff ${first}:${p} ${first}:src/app.ts`, `log -L1,1:${p}`]),
      ...[...commits, ...hidden].flatMap((c) => [`show ${c}`, `show -m -p ${c}`, `log -p ${c}`, `diff ${c} HEAD`, `diff -R ${c} HEAD`, `blame ${c} -- src/big.txt`]),
      ...hidden.map((h) => `diff ${h} ${first}:src/app.ts`),
      `shortlog ${first}`,
    ];
    const asks: [CodeCallName, unknown][] = [
      ...commands.map((command): [CodeCallName, unknown] => ["git", { command }]),
      ...["SECRET", "SECRET_.*", "TOKEN"].flatMap((pattern) => ["content", "count", "files_with_matches"].map((output_mode): [CodeCallName, unknown] => ["grep", { pattern, output_mode, "-C": 5 }])),
      ["glob", { pattern: "**" }],
      ...paths.map((p): [CodeCallName, unknown] => ["read", { file_path: `/inkledger/hard/${p.replaceAll("'", "")}` }]),
    ];
    const leaks: string[] = [];
    let answered = 0;
    const source = sourceOf(hard);
    const located = await library.locate(source);
    if (!located.ok) throw new Error(located.why);
    // Nor their hashes: a short secret could be guessed from them.
    const out = await library.reads(source, located.at, async (place) => new Set([...((await refsOf(place.archive))?.excluded.keys() ?? [])].map((h) => h.slice(0, 7))));
    expect(out.size).toBeGreaterThan(5);
    let indexes = 0;
    for (const [tool, args] of asks) {
      const { text, error } = await ask(tool, args, [hard]);
      if (!error) answered++;
      // What was asked may be said back; what follows the word may not.
      const found = [...new Set(text.match(/SECRET_[A-Z_]+/g) ?? [])];
      if (found.length) leaks.push(`${tool} ${JSON.stringify(args)}: ${found.join(", ")}`);
      const hashes = (text.match(/[0-9a-f]{7,64}/g) ?? []).filter((h) => out.has(h.slice(0, 7)) && !JSON.stringify(args).includes(h));
      if (hashes.length) leaks.push(`${tool} ${JSON.stringify(args)}: the hash ${hashes[0]}`);
      if (/^index [0-9a-f]{12}\.\.[0-9a-f]{12}/m.test(text)) indexes++;
    }
    expect(leaks).toEqual([]);
    // The others keep theirs, as a clone has them.
    expect(indexes).toBeGreaterThan(5);
    // Most of them do answer: it isn't that nothing works.
    expect(answered).toBeGreaterThan(asks.length / 2);
  });
});
