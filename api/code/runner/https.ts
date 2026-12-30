// Git over HTTPS (docs/work/reference-code.md): one host, at the address the server checked, its
// certificate verified, nothing followed elsewhere, no proxy and nobody else's credentials. The token or
// the password goes to git through a pipe (descriptor 3), read once by the script git asks (GIT_ASKPASS)
// and only for that host: it is in no argument, no environment and no file.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import type { HttpsAccess, Remote } from "./protocol";

/** git asks "Password for 'https://<user>@<host>': " (the user is told beforehand): any other question gets nothing. */
const ASKPASS = `#!/bin/sh
case "$1" in
  "Password for 'https://"*"@$IKL_ASKPASS_HOST': ") exec cat <&3 ;;
esac
exit 1
`;

/** How a command reaches a repository: its environment, its settings, and what must never be told. */
export type Net = { env: NodeJS.ProcessEnv; config: readonly string[]; secret?: string; /** Never in git's words as we keep them: a host may say back what it was sent */ hush: readonly string[] };

/** What the host itself said goes whole: it may be what it was sent, however written. */
const HOST_SAID = /^\s*(remote:|(fatal|error): remote error:)/;
/** git's words as they are kept. */
export const hushed = (net: Net | undefined, text: string): string =>
  net === undefined || net.hush.length === 0 ? text : net.hush.reduce((t, hidden) => t.replaceAll(hidden, "***"), text.split(/[\r\n]+/).filter((l) => !HOST_SAID.test(l)).join("\n"));

export type HttpsRemote = Remote & { https: HttpsAccess };
export const overHttps = (r: Remote): r is HttpsRemote => r.https !== undefined;

const scripts = new Map<string, Promise<string>>();
/** The script, written once per runner and per folder: that folder is one programs may run from (/dev/shm is not). */
function askpassIn(home: string): Promise<string> {
  const path = join(home, "askpass");
  const known = scripts.get(path);
  if (known) return known;
  const made = (async () => {
    await mkdir(home, { recursive: true });
    const part = `${path}.${randomBytes(6).toString("hex")}`;
    await writeFile(part, ASKPASS, { mode: 0o500 });
    await rename(part, path);
    return path;
  })();
  scripts.set(path, made);
  made.catch(() => scripts.delete(path));
  return made;
}

/** `fn` with what reaches the repository over HTTPS. `env`: what every git command runs with; `tmp`: where its certificates are meanwhile. */
export async function withHttps<T>(repo: HttpsRemote, o: { env: NodeJS.ProcessEnv; home: string; tmp: string }, fn: (net: Net) => Promise<T>): Promise<T> {
  const { user, secret, ca } = repo.https;
  const askpass = await askpassIn(o.home);
  let dir: string | null = null;
  try {
    const config = [
      "protocol.https.allow=always",
      "credential.helper=",
      `credential.username=${user}`,
      "http.followRedirects=false",
      "http.sslVerify=true",
      "http.proxy=",
      // A host that says nothing for two minutes is gone (one still at work says so every few seconds).
      "http.lowSpeedLimit=1",
      "http.lowSpeedTime=120",
    ];
    if (isIP(repo.host) === 0) config.push(`http.curloptResolve=${repo.host}:${repo.port}:${isIP(repo.ip) === 6 ? `[${repo.ip}]` : repo.ip}`);
    if (ca !== null) {
      await mkdir(o.tmp, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(join(o.tmp, "c-"));
      await chmod(dir, 0o700);
      const [file, none] = [join(dir, "ca.pem"), join(dir, "none")];
      await Promise.all([writeFile(file, ca, { mode: 0o600 }), mkdir(none)]);
      // An empty folder too: where curl has one of its own, the public authorities would still count.
      config.push(`http.sslCAInfo=${file}`, `http.sslCAPath=${none}`);
    }
    const env = { ...o.env, GIT_ALLOW_PROTOCOL: "https", GIT_ASKPASS: askpass, IKL_ASKPASS_HOST: new URL(repo.url).host, NO_PROXY: "*" };
    const basic = Buffer.from(`${user}:${secret}`).toString("base64");
    return await fn({ env, config, secret, hush: [secret, encodeURIComponent(secret), basic, basic.replace(/=+$/, "")] });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** What `execFile` says of a command that failed, as far as git.ts reads it. */
export type RunError = { message: string; killed: boolean; signal: NodeJS.Signals | null; code: string | number | null };

/** As `execFile`, with the secret waiting on descriptor 3 (execFile passes only three). */
export function runWithSecret(args: readonly string[], o: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; secret: string }, done: (err: RunError | null, stdout: string, stderr: string) => void): ChildProcess {
  // A group of its own: what talks to the host is git's child, and one still waiting to connect doesn't notice that git is gone.
  const child = spawn("git", args, { env: o.env, stdio: ["ignore", "pipe", "pipe", "pipe"], detached: true });
  child.kill = (signal = "SIGTERM") => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
    try {
      return process.kill(-child.pid, signal);
    } catch {
      return false;
    }
  };
  const said: { out: Buffer[]; err: Buffer[] } = { out: [], err: [] };
  let held = 0;
  let killed = false;
  let failed: string | null = null;
  const stop = (why: string | null) => {
    failed ??= why;
    killed = child.kill() || killed;
  };
  const timer = setTimeout(() => stop(null), o.timeout);
  const into = (list: Buffer[]) => (b: Buffer) => {
    held += b.length;
    if (held > o.maxBuffer) return stop("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    list.push(b);
  };
  child.stdout?.on("data", into(said.out));
  child.stderr?.on("data", into(said.err));
  const pipe = child.stdio[3];
  if (pipe && "end" in pipe) {
    // A git that never asked (a host that is down) closes it unread: no failure of its own.
    pipe.on("error", () => undefined);
    pipe.end(`${o.secret}\n`);
  }
  let over = false;
  const end = (err: RunError | null) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    done(err, Buffer.concat(said.out).toString("utf8"), Buffer.concat(said.err).toString("utf8"));
  };
  child.on("error", (e: NodeJS.ErrnoException) => end({ message: `git could not start: ${e.code ?? "?"}`, killed: false, signal: null, code: e.code ?? null }));
  child.on("close", (code, signal) => end(code === 0 && failed === null ? null : { message: `git ended with ${failed ?? signal ?? code}`, killed, signal, code: failed ?? code }));
  return child;
}
