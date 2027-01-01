#!/usr/bin/env node
// Makes the inkledger Docker stack (deploy/staging.yml) start from the dev
// server's state: its database (DATABASE_URL in .env) and its installed mods
// (data/modules). The stack's own database is backed up first and replaced.
// The instance key is not copied: a copied database is not a copied server
// (api/modules/instance.ts), so mod licences are activated for this one.
// A failed import puts the stack's previous database back before exiting.
//
//   pnpm docker:from-dev --yes      backup + replace
//   pnpm docker:from-dev --dry-run  print the steps, change nothing
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountsInDump, accountsNow, recreateDatabase, restoreDump, stamp, waitHttpHealthy } from "./lib/docker-ops.mjs";
import { accountsAfter, accountsSaid } from "./lib/restore-accounts.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const COMPOSE = ["compose", "-p", "inkledger", "-f", join(ROOT, "deploy/staging.yml")];
const APP = "inkledger";
const DB = "inkledger-db";
const HEALTH = "http://127.0.0.1:47824/api/health";
const BACKUPS = process.env.INKLEDGER_BACKUP_DIR ?? join(homedir(), "Backups/inkledger");
// The Postgres container holding the dev database: only read from, with pg_dump.
const DEV_PG = process.env.DEV_PG_CONTAINER ?? DB;
const args = new Set(process.argv.slice(2));
const dry = args.has("--dry-run");
if (!dry && !args.has("--yes")) {
  console.error("docker-from-dev: replaces the stack's database (after a backup). Run with --yes, or --dry-run.");
  process.exit(2);
}

const devUrl = new URL(/^DATABASE_URL=(.+)$/m.exec(readFileSync(join(ROOT, ".env"), "utf8"))?.[1].trim() ?? "");
const devDb = devUrl.pathname.slice(1);
const devUser = decodeURIComponent(devUrl.username);
// Never the stack's own database: it is the one this script replaces.
if (!devDb || (DEV_PG === DB && devDb === "inkledger")) throw new Error(`docker-from-dev: refusing to read database "${devDb}" (not a dev database)`);

function run(cmd, argv, opts = {}) {
  console.log(`$ ${cmd} ${argv.join(" ")}${opts.in ? ` < ${opts.in}` : ""}${opts.out ? ` > ${opts.out}` : ""}`);
  if (dry) return;
  const fdIn = opts.in ? openSync(opts.in, "r") : "ignore";
  // Dumps are this user's only: they hold password hashes and sealed credentials.
  const fdOut = opts.out ? openSync(opts.out, "w", 0o600) : "inherit";
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: [fdIn, fdOut, "inherit"] });
  if (typeof fdIn === "number") closeSync(fdIn);
  if (typeof fdOut === "number") closeSync(fdOut);
  if (r.status !== 0) throw new Error(`docker-from-dev: ${cmd} ${argv.slice(0, 2).join(" ")} failed (${r.status ?? r.signal})`);
  if (opts.out && statSync(opts.out).size === 0) throw new Error(`docker-from-dev: ${opts.out} is empty`);
}
const psql = (sql) => ["exec", DB, "psql", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "postgres", "-c", sql];

const t = stamp();
if (!dry) mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
const before = join(BACKUPS, `inkledger-${t}.dump`);
const fromDev = join(BACKUPS, `dev-${devDb}-${t}.dump`);

/** back: the database this run replaced, put back as it was a moment ago. */
function replaceDatabase(dump, { back = false } = {}) {
  // Whoever is off on the database replaced stays off, when it is the same people's (a dev database copied from it).
  const after = dry || back ? null : accountsAfter(accountsInDump(dump, DB, { tag: "docker-from-dev" }), accountsNow(DB));
  if (after?.refused === "owner") throw new Error("no owner of that database is on here: turn one on first");
  recreateDatabase(run, psql);
  // Another database takes this one's place: what opened an account on either opens nothing (end-access.mjs).
  console.log(`$ docker exec -i ${DB} pg_restore | psql (one transaction, ending the access it holds) < ${dump}`);
  if (dry) return;
  restoreDump(dump, DB, { noAcl: true, endAccess: true, after, tag: "docker-from-dev" });
  const said = after && accountsSaid(after);
  if (said) console.log(said);
}

const waitHealthy = async () => (await waitHttpHealthy(HEALTH, 120_000)) !== null;

// 1. Both dumps first: nothing changes until each exists.
run("docker", ["exec", DB, "pg_dump", "-U", "inkledger", "-Fc", "inkledger"], { out: before });
run("docker", ["exec", DEV_PG, "pg_dump", "-U", devUser, "-Fc", "--no-owner", "--no-acl", devDb], { out: fromDev });

const modules = join(ROOT, "data/modules");
try {
  // 2. The app stops, so nothing writes while the database is replaced.
  run("docker", [...COMPOSE, "stop", APP]);
  replaceDatabase(fromDev);

  // 3. The mods dev has installed (files on disk, the database names them).
  if (existsSync(modules)) run("docker", ["cp", modules, `${APP}:/app/data/`]);

  // 4. Up again: migrations and the credential re-seal run at boot.
  run("docker", [...COMPOSE, "up", "-d", "--no-deps", "--no-build", APP]);
  if (existsSync(modules)) run("docker", ["exec", "-u", "root", APP, "chown", "-R", "node:node", "/app/data/modules"]);
  if (dry) process.exit(0);

  const t0 = Date.now();
  const healthy = await waitHealthy();
  // What the server said about the copied state. Unreadable credentials show only once a
  // tracker is used (the first sync or page), so the log is read a little after boot.
  if (healthy) await new Promise((r) => setTimeout(r, 15_000));
  const log = spawnSync("docker", ["logs", "--since", `${Math.ceil((Date.now() - t0) / 1000) + 5}s`, APP], { encoding: "utf8" });
  const notes = [...new Set(`${log.stdout}${log.stderr}`.split("\n").filter((l) => /\[credentials\]|UnreadableCredentials|migrat|licen/i.test(l)).map((l) => l.trim()))];
  for (const l of notes) console.log(`  ${l}`);
  if (notes.some((l) => /UnreadableCredentials/.test(l))) {
    console.log("! Some tracker credentials don't open with this stack's keys: CREDENTIALS_KEY_OLD in .env.inkledger must open dev's (sha256 hex of dev's SESSION_SECRET when dev has no CREDENTIALS_KEY).");
  }
  if (!healthy) throw new Error("not healthy in 120 s");
} catch (error) {
  console.error(`✗ Import failed: ${error.message}`);
  try {
    run("docker", [...COMPOSE, "stop", APP]);
    replaceDatabase(before, { back: true });
    run("docker", [...COMPOSE, "up", "-d", "--no-deps", "--no-build", APP]);
    if (!(await waitHealthy())) throw new Error("the restored stack is not healthy");
    console.error(`✓ Previous database restored from ${before}`);
  } catch (rollbackError) {
    console.error(`✗ Rollback failed: ${rollbackError.message}. The previous database dump is ${before}`);
  }
  process.exit(1);
}
console.log(`✓ inkledger now runs on dev's state (${devDb}) · previous database saved in ${before} · everyone signs in again`);
