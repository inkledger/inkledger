import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants, getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { createGit, deniedPath, failureOf, sparsePatterns, type Git } from "./git";
import { givesWay } from "./machine";
import type { Remote } from "./protocol";

// The runner's git against a real repository over file:// (a runner built for tests): denied paths
// never checked out, the checkout cut loose from the history, and ssh never offered another protocol.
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

const repo = (over: Partial<Remote> = {}): Remote => ({
  url: "file://" + src,
  host: "git.example.it",
  ip: "10.0.0.7",
  port: 22,
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL",
  privateKey: "unused over file://",
  branch: null,
  ...over,
});

/** The host's tip fetched into a history of its own, and its files checked out without the denied paths. */
async function filesAt(git: Git, name: string, deny: readonly string[]): Promise<{ dir: string; commit: string }> {
  const history = join(base, name + ".git");
  const commit = await git.fetchHistory(repo(), history, "main", 60_000);
  const dir = join(base, name);
  await git.filesOf(history, commit, dir, deny);
  return { dir, commit };
}

// Real git processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the runner's git", { timeout: 60_000 }, () => {
  it("a commit's files: what may be read, nothing denied, no link, no .git, no key left", async () => {
    const root = join(base, "root1");
    const git = createGit({ root, protocol: "file" });
    const { dir, commit } = await filesAt(git, "run1", ["secrets/**", "**/*.pem"]);
    expect(commit).toBe(sh(src, "rev-parse", "HEAD"));
    expect(readFileSync(join(dir, "src/app.ts"), "utf8")).toContain("app = 1");
    expect(existsSync(join(dir, ".env.example"))).toBe(true);
    for (const gone of ["secrets/prod.yml", ".env", "config/keys/server.pem", ".claude/settings.json", "docs/.mcp.json", ".git"]) expect(existsSync(join(dir, gone)), gone).toBe(false);
    // A link comes out as a plain file holding its target's name (core.symlinks=false): nothing is followed.
    expect(lstatSync(join(dir, "passwd")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "passwd"), "utf8")).toBe("/etc/passwd");
    expect(readdirSync(join(root, "keys"))).toEqual([]);
  });

  it("try access: the tip, or a missing branch said as such; another protocol is never used", async () => {
    const git = createGit({ root: join(base, "root3"), protocol: "file" });
    expect(await git.testAccess(repo())).toEqual({ ok: true, commit: sh(src, "rev-parse", "HEAD") });
    expect(await git.testAccess(repo({ branch: "nope" }))).toEqual({ ok: false, code: "repoRef" });
    const sshOnly = createGit({ root: join(base, "root4") });
    expect(await sshOnly.testAccess(repo())).toEqual({ ok: false, code: "repoUnreachable" });
    await expect(sshOnly.tip(repo())).rejects.toThrow(/protocol not allowed/);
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
