import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants, getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { createGit, deniedPath, failureOf, sparsePatterns } from "./git";
import { givesWay } from "./machine";
import type { RunnerRepo } from "./protocol";

// The runner's git against a real repository over file:// (a runner built for tests; jobs never
// choose the protocol): denied paths never checked out nor even downloaded, the checkout cut loose
// from the mirror, a later run fetching the new tip, and ssh never offered another protocol.
const base = mkdtempSync(join(tmpdir(), "ikl-git-"));
const src = join(base, "src");
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
const put = (rel: string, text: string) => {
  mkdirSync(join(src, rel, ".."), { recursive: true });
  writeFileSync(join(src, rel), text);
};

beforeAll(() => {
  mkdirSync(src);
  sh(src, "init", "-q", "-b", "main");
  sh(src, "config", "uploadpack.allowFilter", "true");
  sh(src, "config", "uploadpack.allowAnySHA1InWant", "true");
  put("src/app.ts", "export const app = 1;\n");
  put("secrets/prod.yml", "password: SENTINEL-SECRET\n");
  put(".env", "TOKEN=SENTINEL-ENV\n");
  put(".env.example", "TOKEN=\n");
  put("config/keys/server.pem", "SENTINEL-PEM\n");
  put(".claude/settings.json", "{}\n");
  put("docs/.mcp.json", "{}\n");
  symlinkSync("/etc/passwd", join(src, "passwd"));
  sh(src, "add", "-A");
  sh(src, "commit", "-q", "-m", "one");
  sh(src, "branch", "release");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const repo = (over: Partial<RunnerRepo> = {}): RunnerRepo => ({
  label: "shop",
  url: "file://" + src,
  host: "git.example.it",
  ip: "10.0.0.7",
  port: 22,
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL",
  privateKey: "unused over file://",
  branch: null,
  ...over,
});

// Real git processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the runner's git", { timeout: 60_000 }, () => {
  it("a checkout: the files a run may read, nothing denied, no link, no .git; denied blobs never downloaded", async () => {
    const root = join(base, "root1");
    const git = createGit({ root, protocol: "file" });
    const dir = join(base, "run1");
    const commit = await git.checkout(repo(), dir, ["secrets/**", "**/*.pem"]);
    expect(commit).toBe(sh(src, "rev-parse", "HEAD"));
    expect(readFileSync(join(dir, "src/app.ts"), "utf8")).toContain("app = 1");
    expect(existsSync(join(dir, ".env.example"))).toBe(true);
    for (const gone of ["secrets/prod.yml", ".env", "config/keys/server.pem", ".claude/settings.json", "docs/.mcp.json", ".git"]) expect(existsSync(join(dir, gone)), gone).toBe(false);
    // A link comes out as a plain file holding its target's name (core.symlinks=false): nothing is followed.
    expect(lstatSync(join(dir, "passwd")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "passwd"), "utf8")).toBe("/etc/passwd");
    // The mirror never got the denied files' contents.
    const mirror = git.mirrorOf(repo());
    const missing = sh(base, "--git-dir", mirror, "rev-list", "--objects", "--all", "--missing=print");
    const blob = (rel: string) => sh(src, "rev-parse", `HEAD:${rel}`);
    expect(missing).toContain("?" + blob("secrets/prod.yml"));
    expect(missing).toContain("?" + blob("config/keys/server.pem"));
    expect(missing).not.toContain("?" + blob("src/app.ts"));
    // No key left behind.
    expect(readdirSync(join(root, "keys"))).toEqual([]);
  });

  it("a host that takes the blob filter but hands out no blobs later (the old protocol): a whole mirror, kept so, the denied paths still not checked out", async () => {
    const old = join(base, "old");
    mkdirSync(join(old, "src"), { recursive: true });
    mkdirSync(join(old, "secrets"));
    writeFileSync(join(old, "src/app.ts"), "export const app = 1;\n");
    writeFileSync(join(old, "secrets/prod.yml"), "password: SENTINEL-SECRET\n");
    sh(old, "init", "-q", "-b", "main");
    sh(old, "config", "uploadpack.allowFilter", "true");
    sh(old, "add", "-A");
    sh(old, "commit", "-q", "-m", "one");
    const root = join(base, "root-old");
    const git = createGit({ root, protocol: "file", config: ["protocol.version=0"] });
    const commit = await git.checkout(repo({ url: "file://" + old }), join(base, "run-old"), ["secrets/**"]);
    expect(commit).toBe(sh(old, "rev-parse", "HEAD"));
    expect(readFileSync(join(base, "run-old/src/app.ts"), "utf8")).toContain("app = 1");
    expect(existsSync(join(base, "run-old/secrets/prod.yml"))).toBe(false);
    const mirror = git.mirrorOf(repo({ url: "file://" + old }));
    expect(existsSync(join(mirror, "inkledger-full"))).toBe(true);
    // Kept whole: the next run fetches without the filter, straight away.
    writeFileSync(join(old, "src/app.ts"), "export const app = 2;\n");
    sh(old, "commit", "-q", "-am", "two");
    expect(await git.checkout(repo({ url: "file://" + old }), join(base, "run-old2"), ["secrets/**"])).toBe(sh(old, "rev-parse", "HEAD"));
    expect(readFileSync(join(base, "run-old2/src/app.ts"), "utf8")).toContain("app = 2");
    expect(existsSync(join(base, "run-old2/secrets/prod.yml"))).toBe(false);
  });

  it("a later run fetches the new tip into the same mirror; a branch is read as asked", async () => {
    const root = join(base, "root2");
    const git = createGit({ root, protocol: "file" });
    await git.checkout(repo(), join(base, "run2a"), []);
    put("src/app.ts", "export const app = 2;\n");
    sh(src, "commit", "-q", "-am", "two");
    const second = await git.checkout(repo(), join(base, "run2b"), []);
    expect(second).toBe(sh(src, "rev-parse", "HEAD"));
    expect(readFileSync(join(base, "run2b/src/app.ts"), "utf8")).toContain("app = 2");
    const onRelease = await git.checkout(repo({ url: "file://" + src + "/.", branch: "release" }), join(base, "run2c"), []);
    expect(onRelease).toBe(sh(src, "rev-parse", "release"));
    expect(readFileSync(join(base, "run2c/src/app.ts"), "utf8")).toContain("app = 1");
  });

  it("try access: the tip, or a missing branch said as such; another protocol is never used", async () => {
    const git = createGit({ root: join(base, "root3"), protocol: "file" });
    expect(await git.testAccess(repo())).toEqual({ ok: true, commit: sh(src, "rev-parse", "HEAD") });
    expect(await git.testAccess(repo({ branch: "nope" }))).toEqual({ ok: false, code: "repoRef" });
    const sshOnly = createGit({ root: join(base, "root4") });
    expect(await sshOnly.testAccess(repo())).toEqual({ ok: false, code: "repoUnreachable" });
    await expect(sshOnly.checkout(repo(), join(base, "run4"), [])).rejects.toThrow(/protocol not allowed/);
  });

  it("what git does gives way to the rest of the machine, the runner itself doesn't", async () => {
    const own = getPriority();
    const child = createGit({ root: join(base, "root5"), protocol: "file" }).started(join(src, ".git"), ["cat-file", "--batch"]);
    const over = new Promise((r) => child.on("close", r));
    // Its first answer: it is git by now, and it waits for more.
    const answered = new Promise((r) => child.stdout?.once("data", r));
    child.stdin?.write("nothing\n");
    await answered;
    expect(getPriority(child.pid)).toBe(Math.max(own, constants.priority.PRIORITY_BELOW_NORMAL));
    child.stdin?.end();
    await over;
    expect(getPriority()).toBe(own);
    // One that never started, or is over, is no failure.
    expect(() => givesWay({ pid: undefined })).not.toThrow();
    expect(() => givesWay({ pid: child.pid })).not.toThrow();
  });

  it("sparse patterns and the sweep read globs as the server does", () => {
    expect(sparsePatterns(["{fixtures/**/*.sql,*.csv}"]).slice(1, 3)).toEqual(["!/fixtures/**/*.sql", "!/*.csv"]);
    expect(deniedPath("dump.csv", ["{fixtures/**/*.sql,*.csv}"])).toBe(true);
    expect(deniedPath("fixtures/a/seed.sql", ["{fixtures/**/*.sql,*.csv}"])).toBe(true);
    expect(sparsePatterns(["secrets/**", "*.p12", "**/*.pem"])).toEqual(["/*", "!/secrets/**", "!*.p12", "!**/*.pem", "!.claude/**", "!.mcp.json", "!**/.claude/**", "!**/.mcp.json"].map((p) => (p === "!.claude/**" ? "!/.claude/**" : p)));
    // An accent in each way a disk may have it, whichever the rule has: git compares bytes.
    for (const rule of ["donn\u00e9es/**", "donne\u0301es/**"]) {
      expect(sparsePatterns([rule]).filter((p) => p.includes("donn")).sort()).toEqual(["!/donne\u0301es/**", "!/donn\u00e9es/**"]);
      expect(["donn\u00e9es/x", "donne\u0301es/x"].map((p) => deniedPath(p, [rule]))).toEqual([true, true]);
    }
    expect(deniedPath("a/b/.env", [])).toBe(true);
    expect(deniedPath("a/b/.env.example", [])).toBe(false);
    expect(deniedPath("services/x/secrets/a.yml", ["services/*/secrets/**"])).toBe(true);
    expect(deniedPath("deep/cert.P12", ["*.p12"])).toBe(true);
    expect(deniedPath("src/app.ts", ["*.p12"])).toBe(false);
  });

  it("ssh's and git's words, as codes", () => {
    expect(failureOf("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@")).toBe("hostKey");
    expect(failureOf("Host key verification failed.\nfatal: Could not read from remote repository.")).toBe("hostKey");
    expect(failureOf("git@10.0.0.7: Permission denied (publickey).\nfatal: Could not read from remote repository.")).toBe("repoAuth");
    expect(failureOf("ssh: connect to host 10.0.0.7 port 22: Connection refused\nfatal: Could not read from remote repository.")).toBe("repoUnreachable");
    expect(failureOf("fatal: couldn't find remote ref refs/heads/nope")).toBe("repoRef");
    expect(failureOf("fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output")).toBe("repoUnreachable");
    expect(failureOf("fatal: the remote end hung up unexpectedly")).toBe("repoUnreachable");
    expect(failureOf("fatal: loose object is corrupt\nfatal: the remote end hung up unexpectedly")).toBe("git");
  });
});
