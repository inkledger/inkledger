// The runner's git (docs/work/ai-layer.md §4, batch 6): a bare mirror per repository, fetched shallow
// and without blobs, then per run a worktree checked out sparse (the paths never read are never even
// downloaded), cut loose from the mirror and swept once more. git runs with no shell, no system or
// global config, no hooks, no symlinks, no submodules or LFS, one protocol (ssh; file only on a runner
// built for tests, never from a job). ssh reads no config and no agent, takes only the job's deploy key,
// and trusts only the host key the administrator pinned, at the address the server checked.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expandBraces, globMatch, isPrivateName } from "@contracts/codeTools";
import { keyedLock } from "../../lib/locks";
import type { RepoTestAnswer, RunnerRepo } from "./protocol";

/** Always left out of a checkout, whatever the scope says: what would configure an agent reading it. */
export const ALWAYS_DENIED = [".claude/**", ".mcp.json", "**/.claude/**", "**/.mcp.json"];

export type GitFailureCode = Exclude<RepoTestAnswer, { ok: true }>["code"] | "git";

export class GitFailure extends Error {
  readonly code: GitFailureCode;
  /** git's and ssh's own words, whole (the message keeps their start) */
  readonly detail: string;
  constructor(code: GitFailureCode, detail: string) {
    super(`git: ${code}: ${detail.slice(0, 300)}`);
    this.code = code;
    this.detail = detail.slice(0, 16_000);
  }
}

/** What went wrong, from ssh's and git's own words (never shown: only the code leaves the runner). */
export function failureOf(stderr: string): GitFailureCode {
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No (ED25519|ECDSA|RSA) host key is known/i.test(stderr)) return "hostKey";
  if (/Connection refused|Connection timed out|timed out|No route to host|Network is unreachable|Could not resolve|Connection closed by|kex_exchange_identification/i.test(stderr)) return "repoUnreachable";
  if (/Permission denied|Could not read from remote repository|access denied|not authorized|repository not found/i.test(stderr)) return "repoAuth";
  if (/couldn't find remote ref|Remote branch .* not found|not our ref|invalid refspec/i.test(stderr)) return "repoRef";
  return "git";
}

/** Deny globs as sparse-checkout patterns (gitignore syntax, non-cone): everything, less these. */
export function sparsePatterns(deny: readonly string[]): string[] {
  const out = ["/*"];
  for (const g of [...deny, ...ALWAYS_DENIED]) {
    const glob = g.trim();
    if (!glob) continue;
    // A glob with a slash is from the repository's root; without, it matches the name anywhere (as globMatch reads it).
    // Sparse-checkout has no {a,b}: each alternative is a pattern of its own, rooted as the whole glob is.
    const rooted = glob.includes("/");
    for (const alt of expandBraces(glob)) out.push("!" + (rooted && !alt.startsWith("**/") ? "/" + alt.replace(/^\/+/, "") : alt));
  }
  return out;
}

/** A path a run never keeps: a private name in it, or a deny glob over it (globMatch, as the server checks reads). */
export function deniedPath(rel: string, deny: readonly string[]): boolean {
  const parts = rel.split("/");
  return parts.some(isPrivateName) || [...deny, ...ALWAYS_DENIED].some((g) => (g.includes("/") ? globMatch(g, rel) : parts.some((s) => globMatch(g, s))));
}

type Keys = { dir: string; key: string; knownHosts: string };

export type GitOptions = {
  /** Where mirrors, keys and runs live (AI_REPOS_DIR) */
  root: string;
  /** "file" only on a runner built for tests */
  protocol?: "ssh" | "file";
  /** Longest one git command may take */
  timeoutMs?: number;
  /** More `-c` settings for every command: tests only (a server speaking the old protocol) */
  config?: readonly string[];
};

/** A host that takes the blob filter but won't hand out the blobs later (the old protocol without allowAnySHA1InWant). */
const NO_LAZY_FETCH = /unadvertised object|could not fetch [0-9a-f]+ from promisor remote/i;

const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

export function createGit(o: GitOptions) {
  const protocol = o.protocol ?? "ssh";
  const timeoutMs = o.timeoutMs ?? 5 * 60_000;
  const locked = keyedLock<string>();
  const mirrorOf = (repo: Pick<RunnerRepo, "url">) => join(o.root, "mirrors", createHash("sha256").update(repo.url).digest("hex").slice(0, 32) + ".git");

  const allowed = (url: string) => url.startsWith(protocol + "://");

  /** The ssh command git runs: no config, no agent, the job's key alone, the pinned host key at the checked address. */
  const sshCommand = (repo: RunnerRepo | Omit<RunnerRepo, "label">, k: Keys) =>
    [
      "ssh",
      "-F /dev/null",
      `-i ${quote(k.key)}`,
      "-o IdentitiesOnly=yes",
      "-o IdentityAgent=none",
      "-o BatchMode=yes",
      "-o StrictHostKeyChecking=yes",
      "-o UpdateHostKeys=no",
      `-o UserKnownHostsFile=${quote(k.knownHosts)}`,
      "-o GlobalKnownHostsFile=/dev/null",
      `-o HostKeyAlias=${repo.host}`,
      `-o HostName=${repo.ip}`,
      `-o Port=${repo.port}`,
      "-o ConnectTimeout=20",
      "-o ServerAliveInterval=15",
      "-o ServerAliveCountMax=4",
    ].join(" ");

  const envFor = (repo: RunnerRepo | Omit<RunnerRepo, "label"> | null, k: Keys | null): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(o.root, "home"),
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
    GIT_ALLOW_PROTOCOL: protocol,
    GIT_LFS_SKIP_SMUDGE: "1",
    ...(repo && k && protocol === "ssh" ? { GIT_SSH_COMMAND: sshCommand(repo, k), GIT_SSH_VARIANT: "ssh" } : {}),
  });

  // Every git command: these settings first, whatever a repository's own config says.
  const SAFE = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.symlinks=false",
    "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never",
    "-c", "submodule.recurse=false",
    "-c", "fetch.recurseSubmodules=false",
    "-c", "filter.lfs.smudge=",
    "-c", "filter.lfs.process=",
    "-c", "filter.lfs.required=false",
    "-c", "advice.detachedHead=false",
  ];

  const git = (args: readonly string[], env: NodeJS.ProcessEnv, input?: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [...SAFE, "-c", `protocol.${protocol}.allow=always`, ...(o.config ?? []).flatMap((c) => ["-c", c]), ...args],
        { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (err, stdout, stderr) => (err ? reject(new GitFailure(failureOf(String(stderr) + " " + err.message), String(stderr) || err.message)) : resolve(String(stdout))),
      );
      if (input !== undefined) child.stdin?.end(input);
    });

  /** The job's deploy key and pinned host key on disk (0600 in a 0700 folder), removed once `fn` is over. */
  async function withKeys<T>(repo: RunnerRepo | Omit<RunnerRepo, "label">, fn: (k: Keys) => Promise<T>): Promise<T> {
    await mkdir(join(o.root, "keys"), { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(o.root, "keys", "k-"));
    try {
      await chmod(dir, 0o700);
      const k: Keys = { dir, key: join(dir, "id"), knownHosts: join(dir, "known_hosts") };
      await writeFile(k.key, repo.privateKey.trimEnd() + "\n", { mode: 0o600 });
      // With HostKeyAlias the host is looked up by its name alone; the [name]:port form too, to be sure.
      await writeFile(k.knownHosts, `${repo.host} ${repo.hostKey}\n[${repo.host}]:${repo.port} ${repo.hostKey}\n`, { mode: 0o600 });
      return await fn(k);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const refOf = (repo: Pick<RunnerRepo, "branch">) => (repo.branch ? `refs/heads/${repo.branch}` : "HEAD");

  /** The repository's tip as the host has it now (Try access): nothing kept. */
  async function testAccess(repo: Omit<RunnerRepo, "label">): Promise<RepoTestAnswer> {
    if (!allowed(repo.url)) return { ok: false, code: "repoUnreachable" };
    try {
      const out = await withKeys(repo, (k) => git(["ls-remote", "--", repo.url, refOf(repo)], envFor(repo, k)));
      const commit = out.split(/\s/)[0] ?? "";
      return /^[0-9a-f]{40,64}$/.test(commit) ? { ok: true, commit } : { ok: false, code: "repoRef" };
    } catch (e) {
      const code = e instanceof GitFailure && e.code !== "git" ? e.code : "repoUnreachable";
      return { ok: false, code };
    }
  }

  /**
   * The tip fetched into the repository's mirror (made on first use: shallow, no blobs), then
   * checked out into `dir` with the denied paths left out, cut loose from the mirror and swept:
   * `dir` ends up a plain folder of the files a run may read. Returns the commit.
   * A host that takes the blob filter but won't hand the blobs out afterwards gets a full shallow
   * mirror instead, kept so from then on (marked inside it): the denied files' contents are then in
   * the mirror, outside every run folder, and still never checked out.
   */
  async function checkout(repo: RunnerRepo, dir: string, deny: readonly string[]): Promise<string> {
    if (!allowed(repo.url)) throw new GitFailure("repoUnreachable", "protocol not allowed here");
    const mirror = mirrorOf(repo);
    const fullMark = join(mirror, "inkledger-full");
    return locked(mirror, () =>
      withKeys(repo, async (k) => {
        const env = envFor(repo, k);
        await mkdir(join(o.root, "mirrors"), { recursive: true });
        await mkdir(join(o.root, "home"), { recursive: true });
        const attempt = async (): Promise<string> => {
          const filter = existsSync(fullMark) ? [] : ["--filter=blob:none"];
          if (!existsSync(mirror)) {
            await git(["clone", "--bare", "--depth=1", ...filter, "--no-tags", ...(repo.branch ? ["--branch", repo.branch] : []), "--", repo.url, mirror], env).catch(async (e: unknown) => {
              await rm(mirror, { recursive: true, force: true });
              throw e;
            });
          }
          await git(["--git-dir", mirror, "fetch", "--depth=1", ...filter, "--no-tags", "--no-recurse-submodules", "--force", "origin", `+${refOf(repo)}:refs/inkledger/tip`], env);
          const commit = (await git(["--git-dir", mirror, "rev-parse", "--verify", "refs/inkledger/tip^{commit}"], env)).trim();
          await git(["--git-dir", mirror, "worktree", "add", "--no-checkout", "--detach", "--force", "--", dir, commit], env);
          try {
            await git(["-C", dir, "sparse-checkout", "set", "--no-cone", "--stdin"], env, sparsePatterns(deny).join("\n") + "\n");
            // Blobs of the files kept are fetched here (the deploy key is still on disk), the others never.
            await git(["-C", dir, "checkout", "--force", "--detach", commit], env);
          } finally {
            // Cut loose: no .git link left for the agent to follow to the mirror.
            await rm(join(dir, ".git"), { force: true, recursive: true });
            await git(["--git-dir", mirror, "worktree", "prune"], env).catch(() => undefined);
          }
          return commit;
        };
        let commit: string;
        try {
          commit = await attempt();
        } catch (e) {
          if (existsSync(fullMark) || !(e instanceof GitFailure) || !NO_LAZY_FETCH.test(e.detail)) throw e;
          console.warn(`[ai-runner] ${repo.host}: no blobs on demand from this host, its mirror is kept whole from now on`);
          await Promise.all([rm(mirror, { recursive: true, force: true }), rm(dir, { recursive: true, force: true })]);
          await git(["clone", "--bare", "--depth=1", "--no-tags", ...(repo.branch ? ["--branch", repo.branch] : []), "--", repo.url, mirror], env).catch(async (err: unknown) => {
            await rm(mirror, { recursive: true, force: true });
            throw err;
          });
          await writeFile(fullMark, "Kept whole: this host hands out no blobs on demand (docs/work/ai-layer.md, batch 6).\n");
          commit = await attempt();
        }
        await sweep(dir, deny);
        return commit;
      }),
    );
  }

  return { checkout, testAccess, mirrorOf };
}

/** Removes from a checkout anything a run may never read, and every link (none should be there). Returns what went. */
export async function sweep(dir: string, deny: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  async function walk(at: string): Promise<void> {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      const rel = relative(dir, full).split("\\").join("/");
      const st = await lstat(full);
      if (st.isSymbolicLink() || deniedPath(rel, deny)) {
        await (st.isDirectory() ? rm(full, { recursive: true, force: true }) : unlink(full));
        removed.push(rel);
      } else if (st.isDirectory()) await walk(full);
    }
  }
  await walk(dir);
  return removed;
}

export type Git = ReturnType<typeof createGit>;
