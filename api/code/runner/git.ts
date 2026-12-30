// The runner's git (docs/work/ai-layer.md §4, batch 6): a bare mirror per repository, fetched shallow
// and without blobs, then per run a worktree checked out sparse (the paths never read are never even
// downloaded), cut loose from the mirror and swept once more. git runs with no shell, no system or
// global config, no hooks, no symlinks, no submodules or LFS, one protocol per repository (ssh, or https
// for the copies people read: https.ts; file only on a runner built for tests, never from a job). ssh reads no config and no agent, takes only the job's deploy key,
// and trusts only the host key the administrator pinned, at the address the server checked.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { denyGlob, expandBraces, pathDenied } from "@contracts/codeTools";
import { shellWord } from "@contracts/analyze";
import { keyedLock } from "../../lib/locks";
import { CORES, givesWay, MB, MEMORY_MB, placesOn } from "./machine";
import { hushed, overHttps, runWithSecret, withHttps, type Net, type RunError } from "./https";
import type { Remote, RepoTestAnswer, RunnerRepo } from "./protocol";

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
  // Over https: what the host answered, or why it isn't trusted. Said before the rest, as git ends all of them alike.
  if (/The requested URL returned error: 3\d\d/i.test(stderr)) return "redirect";
  if (/SSL certificate (problem|OpenSSL verify result)|certificate verif|certificate has expired|no alternative certificate subject name|certificate subject name|SSL peer certificate|setting certificate/i.test(stderr)) return "certificate";
  if (/Authentication failed for|The requested URL returned error: 40[13]|could not read (Username|Password)|^fatal: repository '.*' not found/im.test(stderr)) return "repoAuth";
  if (/Failed to connect|Couldn't connect|Operation too slow|The requested URL returned error|Empty reply from server|SSL_connect|SSL_ERROR|SSL routines/i.test(stderr)) return "repoUnreachable";
  if (/Connection refused|Connection timed out|timed out|No route to host|Network is unreachable|Could not resolve|Connection closed by|kex_exchange_identification/i.test(stderr)) return "repoUnreachable";
  if (/Permission denied|Could not read from remote repository|access denied|not authorized|repository not found/i.test(stderr)) return "repoAuth";
  if (/couldn't find remote ref|Remote branch .* not found|not our ref|invalid refspec/i.test(stderr)) return "repoRef";
  // Cut off on the way; not when it is the repository here that can't be read or written, whatever git says after that.
  if (/hung up unexpectedly|early EOF|unexpected disconnect|Connection reset|Broken pipe/i.test(stderr) && !/corrupt|bad object|not a git repository|inflate|unable to (write|create|read)|No space left/i.test(stderr)) return "repoUnreachable";
  return "git";
}

/** Deny globs as sparse-checkout patterns (gitignore syntax, non-cone): everything, less these. */
export function sparsePatterns(deny: readonly string[]): string[] {
  const out = ["/*"];
  for (const g of [...deny, ...ALWAYS_DENIED]) {
    const glob = denyGlob(g);
    if (!glob) continue;
    // A glob with a slash is from the repository's root; without, it matches the name anywhere (as globMatch reads it).
    // Sparse-checkout has no {a,b}: each alternative is a pattern of its own, rooted as the whole glob is.
    const rooted = glob.includes("/");
    for (const alt of expandBraces(glob)) out.push("!" + (rooted && !alt.startsWith("**/") ? "/" + alt.replace(/^\/+/, "") : alt));
  }
  return out;
}

/** A path a run never keeps: the server's own read rule (pathDenied), plus what always stays out. */
export function deniedPath(rel: string, deny: readonly string[]): boolean {
  return pathDenied(rel.split("/"), [...deny, ...ALWAYS_DENIED]);
}

/** A host asked over https answers a look within this, or is taken for one that isn't there. */
const HTTPS_LOOK_MS = 45_000;

type SshRemote = Pick<RunnerRepo, "host" | "ip" | "port" | "hostKey" | "privateKey">;
type Keys = { dir: string; key: string; knownHosts: string };

export type GitOptions = {
  /** Where mirrors, keys and runs live (AI_REPOS_DIR) */
  root: string;
  /** Where the keys are while git needs them: memory when there is some (ai-runner.ts), else under root */
  keysDir?: string;
  /** "file" only on a runner built for tests */
  protocol?: "ssh" | "file";
  /** Longest one git command may take */
  timeoutMs?: number;
  /** More `-c` settings for every command: tests only (a server speaking the old protocol) */
  config?: readonly string[];
};

/** A host that takes the blob filter but won't hand out the blobs later (the old protocol without allowAnySHA1InWant). */
const NO_LAZY_FETCH = /unadvertised object|could not fetch [0-9a-f]+ from promisor remote/i;

export function createGit(o: GitOptions) {
  const protocol = o.protocol ?? "ssh";
  const timeoutMs = o.timeoutMs ?? 5 * 60_000;
  const locked = keyedLock<string>();
  const mirrorOf = (repo: Pick<RunnerRepo, "url">) => join(o.root, "mirrors", createHash("sha256").update(repo.url).digest("hex").slice(0, 32) + ".git");

  const allowed = (url: string) => url.startsWith(protocol + "://") || (protocol === "ssh" && url.startsWith("https://"));

  /** The ssh command git runs: no config, no agent, the job's key alone, the pinned host key at the checked address. */
  const sshCommand = (repo: SshRemote, k: Keys) =>
    [
      "ssh",
      "-F /dev/null",
      `-i ${shellWord(k.key)}`,
      "-o IdentitiesOnly=yes",
      "-o IdentityAgent=none",
      "-o BatchMode=yes",
      "-o StrictHostKeyChecking=yes",
      "-o UpdateHostKeys=no",
      `-o UserKnownHostsFile=${shellWord(k.knownHosts)}`,
      "-o GlobalKnownHostsFile=/dev/null",
      `-o HostKeyAlias=${repo.host}`,
      `-o HostName=${repo.ip}`,
      `-o Port=${repo.port}`,
      "-o ConnectTimeout=20",
      "-o ServerAliveInterval=15",
      "-o ServerAliveCountMax=4",
    ].join(" ");

  const envFor = (repo: SshRemote | null, k: Keys | null): NodeJS.ProcessEnv => ({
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
    "-c", `core.deltaBaseCacheLimit=${MEMORY_MB.unpacked}m`,
  ];

  /** Everything git is doing now: stopped with the runner. */
  const underWay = new Set<ChildProcess>();
  const followed = (child: ChildProcess): ChildProcess => {
    underWay.add(givesWay(child));
    const over = () => underWay.delete(child);
    child.on("close", over).on("error", over);
    return child;
  };

  const git = (args: readonly string[], env: NodeJS.ProcessEnv, input?: string, within = timeoutMs, signal?: AbortSignal, maxBuffer = 256 * MB, net?: Net): Promise<string> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason as Error);
      const whole = [...SAFE, "-c", `protocol.${protocol}.allow=always`, ...(net?.config ?? []).flatMap((c) => ["-c", c]), ...(o.config ?? []).flatMap((c) => ["-c", c]), ...args];
      const over = (err: Omit<RunError, "code"> & { code?: unknown } | null, stdout: string, stderr: string) => {
        signal?.removeEventListener("abort", stop);
        if (!err) return resolve(stdout);
        if (signal?.aborted) return reject(signal.reason as Error);
        // Killed for its time: git had nothing to say about it.
        const late = err.killed && err.signal === "SIGTERM" && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `ETIMEDOUT: timed out after ${Math.round(within / 1000)} s ` : "";
        const said = late + (stderr || err.message);
        reject(new GitFailure(failureOf(`${said} ${err.message}`), hushed(net, said)));
      };
      const child = followed(
        net?.secret === undefined
          ? execFile("git", whole, { env, timeout: within, maxBuffer, encoding: "utf8" }, (err, stdout, stderr) => over(err && { message: err.message, killed: err.killed ?? false, signal: err.signal ?? null, code: err.code }, stdout, stderr))
          : runWithSecret(whole, { env, timeout: within, maxBuffer, secret: net.secret }, over),
      );
      // Killed, not left: the answer comes once it and what it started are gone, and nothing writes any more.
      const stop = () => void child.kill();
      signal?.addEventListener("abort", stop, { once: true });
      if (input !== undefined) child.stdin?.end(input);
    });

  /** The job's deploy key and pinned host key on disk (0600 in a 0700 folder), removed once `fn` is over. */
  async function withKeys<T>(repo: SshRemote, fn: (k: Keys) => Promise<T>): Promise<T> {
    const keys = o.keysDir ?? join(o.root, "keys");
    await mkdir(keys, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(keys, "k-"));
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

  /** What reaches a repository, whichever its way, for the time of `fn`. */
  function reaching<T>(repo: Remote, fn: (net: Net) => Promise<T>): Promise<T> {
    if (overHttps(repo)) return withHttps(repo, { env: envFor(null, null), home: join(o.root, "home"), tmp: o.keysDir ?? join(o.root, "keys") }, fn);
    const { hostKey, privateKey } = repo;
    if (hostKey === undefined || privateKey === undefined) throw new GitFailure("repoAuth", "no key to reach it with");
    const ssh = { ...repo, hostKey, privateKey };
    return withKeys(ssh, (k) => fn({ env: envFor(ssh, k), config: [], hush: [] }));
  }
  /** One command that talks to the host. */
  const asking = (net: Net, args: readonly string[], within = timeoutMs, signal?: AbortSignal): Promise<string> => git(args, net.env, undefined, within, signal, undefined, net);
  const lookMs = (repo: Remote): number => (overHttps(repo) ? Math.min(HTTPS_LOOK_MS, timeoutMs) : timeoutMs);

  const refOf = (repo: Pick<RunnerRepo, "branch">) => (repo.branch ? `refs/heads/${repo.branch}` : "HEAD");

  /** The repository's tip as the host has it now (Try access): nothing kept. */
  async function testAccess(repo: Remote): Promise<RepoTestAnswer> {
    if (!allowed(repo.url)) return { ok: false, code: "repoUnreachable" };
    try {
      const out = await reaching(repo, (net) => asking(net, ["ls-remote", "--", repo.url, refOf(repo)], lookMs(repo)));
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

  /** What the host has now, asked without fetching: the branch followed (the remote's default when none is set) and its last commit. */
  async function tip(repo: Remote): Promise<{ branch: string; commit: string }> {
    if (!allowed(repo.url)) throw new GitFailure("repoUnreachable", "protocol not allowed here");
    const out = await reaching(repo, (net) => asking(net, ["ls-remote", ...(repo.branch ? [] : ["--symref"]), "--", repo.url, refOf(repo)], lookMs(repo)));
    const lines = out.split("\n");
    const commit = lines.map((l) => /^([0-9a-f]{40,64})\t/.exec(l)?.[1]).find((c) => c !== undefined);
    const branch = repo.branch ?? lines.map((l) => /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(l)?.[1]).find((b) => b !== undefined);
    // The name comes from the host: read as a branch of ours, or not at all.
    if (!commit || !branch || !BRANCH.test(branch) || branch.startsWith("-") || branch.includes("..")) throw new GitFailure("repoRef", "no such branch");
    return { branch, commit };
  }

  /**
   * A repository's whole history on one branch, in `dir` (bare): cloned on first use, its tip fetched
   * from then on, a rewritten branch followed. Unlike a run's mirror it holds every file's content, the
   * denied ones too: nobody reads it, what people read is made from it (archive.ts). What is fetched
   * waits at INCOMING until it is taken (`take`). Returns the tip fetched. Stopped by `signal`: rejects
   * with its reason once nothing writes any more; what is left half made is swept by whoever stopped it.
   */
  async function fetchHistory(repo: Remote, dir: string, branch: string, firstTimeoutMs: number, signal?: AbortSignal): Promise<string> {
    if (!allowed(repo.url)) throw new GitFailure("repoUnreachable", "protocol not allowed here");
    return reaching(repo, async (net) => {
      const env = envFor(null, null);
      await mkdir(join(o.root, "home"), { recursive: true });
      const first = !existsSync(dir);
      if (first) {
        // Beside it and then renamed: a clone cut off is never taken for a whole one.
        const part = `${dir}.part`;
        await rm(part, { recursive: true, force: true });
        await git(["init", "--bare", "--quiet", "--", part], env);
        await rename(part, dir);
      }
      // A first fetch cut off leaves an empty repository: the next one starts it again.
      const known = !first && (await git(["--git-dir", dir, "rev-parse", "--verify", "--quiet", `${TIP}^{commit}`], env).then(() => true, () => false));
      // Its address as it is now: the history itself remembers none.
      await asking(net, ["--git-dir", dir, "-c", "gc.autoDetach=false", "-c", "maintenance.autoDetach=false", ...PACKING, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--force", "--", repo.url, `+refs/heads/${branch}:${INCOMING}`], known ? timeoutMs : firstTimeoutMs, signal);
      return (await git(["--git-dir", dir, "rev-parse", "--verify", `${INCOMING}^{commit}`], env)).trim();
    });
  }

  /** What was fetched becomes the history's tip (null: it is left aside, and git drops it in time), and the commits still read are held: a branch written again takes none of them away. */
  async function take(dir: string, commit: string | null, kept: readonly string[]): Promise<void> {
    const env = envFor(null, null);
    const there = (await git(["--git-dir", dir, "for-each-ref", "--format=%(refname)", "refs/inkledger/"], env)).split("\n").filter(Boolean);
    const wanted = new Set([TIP, ...kept.map((c) => KEPT + c)]);
    const lines = [...(commit ? [`update ${TIP} ${commit}`] : []), ...kept.map((c) => `update ${KEPT}${c} ${c}`), ...there.filter((r) => !wanted.has(r)).map((r) => `delete ${r}`)];
    await git(["--git-dir", dir, "update-ref", "--stdin"], env, lines.join("\n") + "\n");
  }

  /** `commit` of a history checked out into `dir` without the denied paths, cut loose from it and swept: plain files, no link, no .git. */
  async function filesOf(history: string, commit: string, dir: string, deny: readonly string[]): Promise<void> {
    const env = envFor(null, null);
    await git(["--git-dir", history, "worktree", "add", "--no-checkout", "--detach", "--force", "--", dir, commit], env);
    try {
      await git(["-C", dir, "sparse-checkout", "set", "--no-cone", "--stdin"], env, sparsePatterns(deny).join("\n") + "\n");
      await git(["-C", dir, "checkout", "--force", "--detach", commit], env);
    } finally {
      await rm(join(dir, ".git"), { force: true, recursive: true });
      await git(["--git-dir", history, "worktree", "prune"], env).catch(() => undefined);
    }
    await sweep(dir, deny);
  }

  /** A git command that only reads a history: no key, no network, no pager, no program of the repository's own. Its output is held whole, so no longer than an answer may be. */
  const readHistory = (history: string, args: readonly string[], within: number): Promise<string> =>
    git(["--no-pager", "--no-optional-locks", "--literal-pathspecs", "--git-dir", history, ...args], { ...envFor(null, null), GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" }, undefined, within, undefined, MEMORY_MB.answer * MB);

  /** A git command over a repository on this disk, started: no key, no network. Its output is read as it comes (archive.ts). */
  const started = (dir: string, args: readonly string[]): ChildProcess =>
    followed(spawn("git", [...SAFE, "--no-pager", "--no-optional-locks", "--git-dir", dir, ...args], { env: { ...envFor(null, null), GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" }, stdio: ["pipe", "pipe", "pipe"] }));

  /** The runner stops: so does whatever git was doing. */
  const stop = (): void => {
    for (const child of underWay) child.kill();
  };

  return { checkout, testAccess, mirrorOf, tip, fetchHistory, take, filesOf, readHistory, started, stop };
}

/** Where a history keeps the last commit taken, the one just fetched, and the earlier ones still read. */
export const TIP = "refs/inkledger/tip";
const INCOMING = "refs/inkledger/incoming";
const KEPT = "refs/inkledger/kept/";

/** What git may take while it packs: a very big file goes in as it is, and a core is left free, each thread with a small window. Not for commands that show a file: past that size git calls it binary. */
export const PACKING = ["-c", "core.bigFileThreshold=64m", "-c", `pack.windowMemory=${Math.min(64, Math.ceil(MEMORY_MB.packing / placesOn(CORES).threads))}m`, "-c", "pack.deltaCacheSize=64m", "-c", `pack.threads=${placesOn(CORES).threads}`] as const;

/** What a git command cut off leaves in a repository, and would stop the next one: its locks, packs half written. Only while nothing writes there. */
export async function sweepGit(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (/\.lock$|^tmp_|^packed-refs\.new$|^pack-[0-9a-f]+\.keep$/.test(e.name)) await rm(join(e.parentPath, e.name), { recursive: true, force: true });
  }
}
const BRANCH = /^[A-Za-z0-9._/+@#-]{1,200}$/;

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
