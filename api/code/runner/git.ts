// The runner's git (docs/work/reference-code.md): a repository's history on one branch, kept bare, and a
// commit of it checked out sparse (the paths never read are not written), cut loose from the history
// and swept once more. git runs with no shell, no system or global config, no hooks, no symlinks, no
// submodules or LFS, one protocol per repository (ssh, or https: https.ts; file only on a runner built
// for tests). ssh reads no config and no agent, takes only the repository's deploy key, and trusts only
// the host key the administrator pinned, at the address the server checked.
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { ALWAYS_DENIED, denies, denyGlob, expandBraces } from "@contracts/codeTools";
import { shellWord } from "@contracts/analyze";
import { CORES, followed, givesWay, MB, MEMORY_MB, placesOn, startsWhole } from "./machine";
import { causeOf, withoutHost } from "./causes";
import { overHttps, repeats, runWithSecret, withHttps, type Net, type RunError } from "./https";
import type { Remote, RepoTestAnswer } from "./protocol";

export type GitFailureCode = Exclude<RepoTestAnswer, { ok: true }>["code"] | "git";

export class GitFailure extends Error {
  readonly code: GitFailureCode;
  /** `why`: in our words (causes.ts); git's and ssh's own only when they come from a host reached over ssh, which is sent no secret */
  constructor(code: GitFailureCode, why: string) {
    super(`git: ${code}: ${why.slice(0, 300)}`);
    this.code = code;
  }
}

/** What went wrong, from ssh's and git's own words (never shown: only the code leaves the runner). The host's are not read: it doesn't choose the code. */
export function failureOf(said: string, over: "ssh" | "https" = "ssh"): GitFailureCode {
  const stderr = withoutHost(said);
  if (over === "ssh" && /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No (ED25519|ECDSA|RSA) host key is known/i.test(stderr)) return "hostKey";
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
    // git compares bytes: an accent goes in each way a disk may have it (the sweep takes what is still there).
    for (const alt of expandBraces(glob)) for (const way of new Set([alt, alt.normalize("NFC"), alt.normalize("NFD")])) out.push("!" + (rooted && !way.startsWith("**/") ? "/" + way.replace(/^\/+/, "") : way));
  }
  return out;
}

/** A path a run never keeps: the server's own read rule (pathDenied), plus what always stays out. */
export const deniedPath = (rel: string, deny: readonly string[]): boolean => deniedBy(deny)(rel);
/** The same for many paths: the globs are read once. */
export function deniedBy(deny: readonly string[]): (rel: string) => boolean {
  const denied = denies([...deny, ...ALWAYS_DENIED]);
  return (rel) => denied(rel.split("/"));
}

/** A host asked over https answers a look within this, or is taken for one that isn't there. */
const HTTPS_LOOK_MS = 45_000;

type SshRemote = { host: string; ip: string; port: number; hostKey: string; privateKey: string };
type Keys = { dir: string; key: string; knownHosts: string };

export type GitOptions = {
  /** Where the copies and keys live (AI_REPOS_DIR) */
  root: string;
  /** Where the keys are while git needs them: memory when there is some (ai-runner.ts), else under root */
  keysDir?: string;
  /** "file" only on a runner built for tests */
  protocol?: "ssh" | "file";
  /** Longest one git command may take */
  timeoutMs?: number;
};

export function createGit(o: GitOptions) {
  const protocol = o.protocol ?? "ssh";
  const timeoutMs = o.timeoutMs ?? 5 * 60_000;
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

  const git = (args: readonly string[], env: NodeJS.ProcessEnv, input?: string, within = timeoutMs, signal?: AbortSignal, maxBuffer = 256 * MB, net?: Net): Promise<string> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason as Error);
      const whole = [...SAFE, "-c", `protocol.${protocol}.allow=always`, ...(net?.config ?? []).flatMap((c) => ["-c", c]), ...args];
      const over = (err: Omit<RunError, "code"> & { code?: unknown } | null, stdout: string, stderr: string) => {
        signal?.removeEventListener("abort", stop);
        if (!err) return resolve(stdout);
        if (signal?.aborted) return reject(signal.reason as Error);
        // Killed for its time: git had nothing to say about it.
        const tooMuch = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const late = !tooMuch && err.killed && err.signal === "SIGTERM";
        const said = (late ? `ETIMEDOUT: timed out after ${Math.round(within / 1000)} s ` : "") + (stderr || err.message);
        const ended = tooMuch ? "more than it may say" : late ? `stopped after ${Math.round(within / 1000)} s` : typeof err.code === "number" ? `exit ${err.code}` : (err.signal ?? (typeof err.code === "string" ? err.code : "not started"));
        const ssh = net !== undefined && net.secret === undefined;
        reject(new GitFailure(failureOf(`${said}\n${err.message}`, ssh ? "ssh" : "https"), ssh ? said : causeOf(said, ended)));
      };
      const child = followed(givesWay(
        net?.secret === undefined
          ? execFile("git", whole, { env, timeout: within, maxBuffer, encoding: "utf8" }, (err, stdout, stderr) => over(err && { message: err.message, killed: err.killed ?? false, signal: err.signal ?? null, code: err.code }, stdout, stderr))
          : runWithSecret(whole, { env, timeout: within, maxBuffer, secret: net.secret }, over),
      ));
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
    return withKeys(ssh, (k) => fn({ env: envFor(ssh, k), config: [] }));
  }
  /** One command that talks to the host. */
  const asking = (net: Net, args: readonly string[], within = timeoutMs, signal?: AbortSignal): Promise<string> => git(args, net.env, undefined, within, signal, undefined, net);
  const lookMs = (repo: Remote): number => (overHttps(repo) ? Math.min(HTTPS_LOOK_MS, timeoutMs) : timeoutMs);

  const refOf = (repo: Pick<Remote, "branch">) => (repo.branch ? `refs/heads/${repo.branch}` : "HEAD");

  /** The repository's tip as the host has it now (Try access): nothing kept. */
  async function testAccess(repo: Remote): Promise<RepoTestAnswer> {
    if (!allowed(repo.url)) return { ok: false, code: "repoUnreachable" };
    try {
      const out = await reaching(repo, (net) => asking(net, ["ls-remote", "--", repo.url, refOf(repo)], lookMs(repo)));
      const commit = out.split(/\s/)[0] ?? "";
      return /^[0-9a-f]{40,64}$/.test(commit) && !(overHttps(repo) && repeats(repo.https, commit)) ? { ok: true, commit } : { ok: false, code: "repoRef" };
    } catch (e) {
      const code = e instanceof GitFailure && e.code !== "git" ? e.code : "repoUnreachable";
      return { ok: false, code };
    }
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
    // Said to whoever reads, as the version they read. A branch an administrator wrote is their own word.
    if (overHttps(repo) && [commit, ...(repo.branch === null ? [branch] : [])].some((name) => repeats(repo.https, name))) throw new GitFailure("repoRef", "its branch or commit is named as what it was sent");
    return { branch, commit };
  }

  /**
   * A repository's whole history on one branch, in `dir` (bare): cloned on first use, its tip fetched
   * from then on, a rewritten branch followed. It holds every file's content, the denied ones too: nobody reads it, what people read is made from it (archive.ts). What is fetched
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
    startsWhole("git", [...SAFE, "--no-pager", "--no-optional-locks", "--git-dir", dir, ...args], { env: { ...envFor(null, null), GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" }, stdio: ["pipe", "pipe", "pipe"] });

  return { testAccess, tip, fetchHistory, take, filesOf, readHistory, started };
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

/** Removes from a checkout anything a run may never read, and every link (none should be there). */
export async function sweep(dir: string, deny: readonly string[]): Promise<void> {
  const denied = deniedBy(deny);
  async function walk(at: string): Promise<void> {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      const rel = relative(dir, full).split("\\").join("/");
      if (entry.isSymbolicLink() || denied(rel)) await (entry.isDirectory() ? rm(full, { recursive: true, force: true }) : unlink(full));
      else if (entry.isDirectory()) await walk(full);
    }
  }
  await walk(dir);
}

export type Git = ReturnType<typeof createGit>;
