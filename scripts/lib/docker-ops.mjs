// The Docker steps the deploy scripts share (docker-update.mjs's single stack, docker-cluster.mjs,
// docker-from-dev.mjs): the backups' timestamp, a dump into a private file, a restore, building or
// pulling the images, pruning old ones, waiting on a health URL. Each caller keeps its own flags; what
// prints a step and honours --dry-run is the caller's run(). api/dockerOps.test.ts locks the arguments.
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { END_ACCESS, LIVE_ACCESS } from "./end-access.mjs";

/** Local time, as the backups already there are named (20261221-093504). */
export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * pg_dump of the inkledger database in a container into file: true, or false with no file left (an
 * empty or half dump is never taken for a backup later).
 */
export function dumpTo(file, container, { spawn = spawnSync } = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // This user's only: a dump holds password hashes and sealed credentials.
  const fd = openSync(file, "w", 0o600);
  const r = spawn("docker", ["exec", container, "pg_dump", "-U", "inkledger", "-Fc", "inkledger"], { stdio: ["ignore", fd, "inherit"] });
  closeSync(fd);
  if (r.status !== 0 || statSync(file).size === 0) {
    unlinkSync(file);
    return false;
  }
  console.log(`✓ Backup ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)`);
  return true;
}

/** The inkledger database dropped and created empty, through the caller's run and psql (its container). */
export function recreateDatabase(run, psql) {
  run("docker", psql("DROP DATABASE IF EXISTS inkledger WITH (FORCE)"));
  run("docker", psql("CREATE DATABASE inkledger OWNER inkledger"));
}

/** docker's arguments for a pg_restore into the inkledger database (--no-acl: a dump of another server's). */
export const pgRestoreArgs = (container, { noAcl = false } = {}) => ["exec", "-i", container, "pg_restore", "-U", "inkledger", "-d", "inkledger", "--no-owner", ...(noAcl ? ["--no-acl"] : []), "--exit-on-error"];

/**
 * The dump as SQL, then what ends the access it holds, in one transaction: a restore stopped half way leaves
 * an empty database, never one that lets in again whoever was shut out since. A pg_restore that fails closes
 * the COPY it may have left open, then calls a function there isn't: the transaction fails.
 */
const RESTORE_ENDING_ACCESS = String.raw`{
  pg_restore --no-owner "$@" --exit-on-error --file=- || printf '\n\\.\nSELECT public.pg_restore_failed();\n'
  printf %s "$END_ACCESS"
} | psql --no-psqlrc --quiet --output=/dev/null --single-transaction -v ON_ERROR_STOP=1 -U inkledger -d inkledger`;

/** docker's arguments for the same restore when it ends the access the dump holds. */
export const pgRestoreEndingAccessArgs = (container, { noAcl = false } = {}) => ["exec", "-i", "-e", `END_ACCESS=${END_ACCESS}`, container, "sh", "-c", RESTORE_ENDING_ACCESS, "sh", ...(noAcl ? ["--no-acl"] : [])];

/** What opens an account now (end-access.mjs, LIVE_ACCESS), or null when the database can't say. */
export function liveAccess(container, { spawn = spawnSync } = {}) {
  const r = spawn("docker", ["exec", "-i", container, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "inkledger", "-At"], { input: LIVE_ACCESS, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? "").split("\n").filter(Boolean) : null;
}

/** Each account as it may sign in now ("id off|on <digest of its password> name"), or null when the database can't say. */
export function accountsNow(container, { spawn = spawnSync } = {}) {
  const sql = "SELECT id || ' ' || CASE WHEN disabled_at IS NULL THEN 'on' ELSE 'off' END || ' ' || md5(coalesce(password_hash, '')) || ' ' || coalesce(username, '#' || id) FROM users ORDER BY id";
  const r = spawn("docker", ["exec", container, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "inkledger", "-Atc", sql], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? "").split("\n").filter(Boolean) : null;
}

/**
 * What to say after a dump took the database's place: accounts and passwords are the dump's, so whoever was
 * turned off since is on again, and a password changed since is the old one. Null when there is nobody.
 */
export function accountsBack(before, after) {
  if (!before || !after) return "! Accounts and passwords are the dump's: turn off again whoever was turned off since, and reset again any password reset since (Settings › Users)";
  const read = (lines) => new Map(lines.map((l) => /^(\d+) (on|off) (\S+) (.*)$/.exec(l)).filter(Boolean).map(([, id, state, password, name]) => [id, { off: state === "off", password, name }]));
  const then = read(before);
  const on = [...read(after)].filter(([id, a]) => !a.off && then.has(id)).map(([id, a]) => ({ name: a.name, was: then.get(id), password: a.password }));
  const turnOff = on.filter((a) => a.was.off).map((a) => a.name);
  const reset = on.filter((a) => !a.was.off && a.was.password !== a.password).map((a) => a.name);
  const lines = [
    ...(turnOff.length ? [`! Turned off since that dump, on again now: ${turnOff.join(", ")}. Turn them off again (Settings › Users)`] : []),
    ...(reset.length ? [`! Their password is the dump's again, not the one set since: ${reset.join(", ")}. Reset it if it was changed because someone knew it (Settings › Users)`] : []),
  ];
  return lines.length ? lines.join("\n") : null;
}

/**
 * A dump restored into the (empty) inkledger database; throws when pg_restore fails. endAccess: the
 * sessions, keys, tokens and links it holds open nothing (any dump but one made a moment ago).
 */
export function restoreDump(file, container, { noAcl = false, endAccess = false, tag = "docker-update", spawn = spawnSync } = {}) {
  const fd = openSync(file, "r");
  try {
    const r = spawn("docker", endAccess ? pgRestoreEndingAccessArgs(container, { noAcl }) : pgRestoreArgs(container, { noAcl }), { stdio: [fd, "inherit", "inherit"] });
    if (r.status !== 0) throw new Error(`${tag}: pg_restore failed (${r.status ?? r.signal})`);
  } finally {
    closeSync(fd);
  }
}

/**
 * The new images through the caller's run: this checkout built (with the caller's build args), or a
 * release pulled and tagged; then the AI runner's the same way when it is set up.
 */
export function newImages(run, { image, sha, release, buildArgs = [], runnerImage = null, runnerRelease }) {
  const one = (repo, from, args) => {
    if (from) {
      run("docker", ["pull", from]);
      run("docker", ["tag", from, `${repo}:${sha}`]);
      run("docker", ["tag", from, `${repo}:latest`]);
    } else run("docker", ["build", ...args, "-t", `${repo}:${sha}`, "-t", `${repo}:latest`, "."]);
  };
  one(image, release, buildArgs);
  if (runnerImage) one(runnerImage, runnerRelease, ["--target", "runner"]);
}

/**
 * Space: every update tags a new image and grows the build cache. The kept tags and the newest 3
 * builds of each repository stay; older ones, dangling images and the cache over 4 GB go. ownOnly: a
 * server shared with other stacks, where only these repositories' tags go.
 */
export function pruneImages({ repos, keep, cwd, ownOnly = false, spawn = spawnSync }) {
  const kept = new Set(keep);
  for (const repo of repos) {
    const listed = spawn("docker", ["images", repo, "--format", "{{.CreatedAt}}\t{{.Tag}}"], { cwd, encoding: "utf8" }).stdout?.trim() ?? "";
    const tags = listed
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([, tag]) => tag)
      .filter((tag) => tag && tag !== "<none>" && !kept.has(tag));
    const old = tags.slice(3).map((tag) => `${repo}:${tag}`);
    if (old.length) spawn("docker", ["rmi", ...old], { cwd, stdio: "ignore" });
  }
  if (ownOnly) return;
  spawn("docker", ["image", "prune", "-f"], { cwd, stdio: "ignore" });
  spawn("docker", ["builder", "prune", "-f", "--keep-storage", "4gb"], { cwd, stdio: "ignore" });
}

/** A URL answering OK within the time: the ms it took, or null. Polled every 250 ms; errors count as not yet. */
export async function waitHttpHealthy(url, timeoutMs, { fetch: get = fetch, pause = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const t0 = now();
  while (now() - t0 < timeoutMs) {
    try {
      if ((await get(url)).ok) return now() - t0;
    } catch {
      // not answering yet
    }
    await pause(250);
  }
  return null;
}
