#!/usr/bin/env node
// Several processes migrating one Postgres database at once, as a deploy where two workers overlap or a
// canary starting beside the owner does: the migration lock (api/queries/connection.ts) lets one migrate
// and the others find it done. Three rounds: owners racing on a fresh database; a start while another
// session holds the lock (it gives up with the lock's message); an owner and a canary racing on the next
// version's compatible migration. Real Postgres only: the unit tests run PGlite, one connection.
//   pnpm test:db && node scripts/migrate-race.mjs [--processes 4] [--require]
// Only the test database (inkledger-test-db, 127.0.0.1:54331): it makes a database of its own there
// and drops it. Without it running, it says so and passes, unless --require.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = join(fileURLToPath(import.meta.url), "../..");
const TEST_DB = "postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger";
const args = process.argv.slice(2);
const n = Number(args[args.indexOf("--processes") + 1]) || 4;
const url = new URL(process.env.MIGRATE_RACE_URL ?? TEST_DB);
if (url.port !== "54331" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("migrate-race: only the test database on 127.0.0.1:54331, never " + url.host);

const admin = new pg.Client({ connectionString: url.toString() });
try {
  await admin.connect();
} catch (e) {
  console.log("migrate-race: skipped, the test database doesn't answer (pnpm test:db): " + (e instanceof Error ? e.message : String(e)));
  process.exit(args.includes("--require") ? 1 : 0);
}

const name = "ikl_migrate_race_" + process.pid;
const target = new URL(url.toString());
target.pathname = "/" + name;
const run = (extra = {}) =>
  new Promise((resolve) => {
    const child = spawn(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "migrate-race-child.ts")], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: target.toString(), NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off", ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });

let failed = false;
const fail = (why) => {
  failed = true;
  console.error("migrate-race: " + why);
};
const counts = async (db) => (await db.query("select count(*)::int as n, count(distinct created_at)::int as d from drizzle.__drizzle_migrations")).rows[0];

/** This build's migrations plus a compatible one of the next version, in a folder of their own. */
function nextVersion() {
  const dir = mkdtempSync(join(tmpdir(), "ikl-race-next-"));
  cpSync(join(ROOT, "drizzle"), dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const j = JSON.parse(readFileSync(file, "utf8"));
  const last = j.entries.reduce((max, e) => Math.max(max, e.when), 0);
  writeFileSync(join(dir, "9990_race_next.sql"), 'CREATE TABLE "race_next" ("id" integer PRIMARY KEY, "user_id" integer REFERENCES "users"("id") ON DELETE cascade);');
  j.entries.push({ idx: j.entries.length, version: "7", when: last + 1000, tag: "9990_race_next", breakpoints: true });
  writeFileSync(file, JSON.stringify(j));
  return { dir, journal: j.entries.length };
}

const next = nextVersion();
try {
  await admin.query('CREATE DATABASE "' + name + '"');
  const db = new pg.Client({ connectionString: target.toString() });
  await db.connect();
  try {
    // 1. Owners racing on a fresh database: one migrates, every one starts.
    const journal = JSON.parse(readFileSync(join(ROOT, "drizzle", "meta", "_journal.json"), "utf8")).entries.length;
    const results = await Promise.all(Array.from({ length: n }, () => run()));
    results.forEach((r, i) => r.code !== 0 && fail("owner " + (i + 1) + " failed (" + r.code + "):\n" + r.out.trim()));
    const applied = await counts(db);
    const registry = (await db.query("select count(*)::int as n from migration_compat")).rows[0];
    console.log("migrate-race: " + n + " owners; " + applied.n + " migrations applied (" + applied.d + " distinct, journal " + journal + "), " + registry.n + " in the registry");
    if (applied.n !== journal || applied.d !== journal || registry.n !== journal) fail("round 1: migrations applied twice or missing");

    // 2. Another session holds the lock: a start waits, then gives up saying why.
    const holder = new pg.Client({ connectionString: target.toString() });
    await holder.connect();
    try {
      await holder.query("select pg_advisory_lock(hashtext('ikl-migrate'))");
      const held = await run({ MIGRATE_LOCK_WAIT_MS: "1500" });
      if (held.code === 0 || !/Another process has been migrating this database/.test(held.out)) fail("round 2: a start under a held lock didn't refuse with the lock's message:\n" + held.out.trim());
      else console.log("migrate-race: a start under a held lock gave up: ok");
    } finally {
      await holder.end();
    }

    // 3. The next version's owner and canary at once: its compatible migration applied once, both start.
    const pair = await Promise.all([run({ MIGRATIONS_DIR: next.dir }), run({ MIGRATIONS_DIR: next.dir, INKLEDGER_ROLE: "canary" })]);
    pair.forEach((r, i) => r.code !== 0 && fail((i === 0 ? "owner" : "canary") + " of the next version failed (" + r.code + "):\n" + r.out.trim()));
    const after = await counts(db);
    const raced = (await db.query("select compatible from migration_compat where tag = '9990_race_next'")).rows;
    console.log("migrate-race: owner + canary; " + after.n + " migrations applied (journal " + next.journal + "), the next one recorded " + JSON.stringify(raced));
    if (after.n !== next.journal || after.d !== next.journal || raced.length !== 1 || raced[0].compatible !== true) fail("round 3: the next version's migration applied twice, missing or not recorded compatible");
  } finally {
    await db.end();
  }
} finally {
  rmSync(next.dir, { recursive: true, force: true });
  await admin.query('DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)').catch((e) => console.error("migrate-race: couldn't drop " + name + ": " + e.message));
  await admin.end();
}
if (failed) {
  console.error("migrate-race: FAILED");
  process.exit(1);
}
console.log("migrate-race: ok");
