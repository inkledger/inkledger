#!/usr/bin/env node
// Several processes migrating one fresh Postgres database at once (a deploy where two workers overlap,
// or a canary starting beside the owner): the migration lock (api/queries/connection.ts) must let one
// migrate and the others find it done. Real Postgres only: the unit tests run PGlite, one connection.
//   pnpm test:db && node scripts/migrate-race.mjs [--processes 4] [--require]
// Only the test database (inkledger-test-db, 127.0.0.1:54331): it makes a database of its own there
// and drops it. Without it running, it says so and passes, unless --require.
import { spawn } from "node:child_process";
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
const run = () =>
  new Promise((resolve) => {
    const child = spawn(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "migrate-race-child.ts")], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: target.toString(), NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });

let failed = false;
try {
  await admin.query('CREATE DATABASE "' + name + '"');
  const results = await Promise.all(Array.from({ length: n }, run));
  results.forEach((r, i) => {
    if (r.code !== 0) {
      failed = true;
      console.error("process " + (i + 1) + " failed (" + r.code + "):\n" + r.out.trim());
    }
  });
  const db = new pg.Client({ connectionString: target.toString() });
  await db.connect();
  try {
    const journal = (await import("../drizzle/meta/_journal.json", { with: { type: "json" } })).default.entries.length;
    const applied = (await db.query("select count(*)::int as n, count(distinct created_at)::int as d from drizzle.__drizzle_migrations")).rows[0];
    const registry = (await db.query("select count(*)::int as n from migration_compat")).rows[0];
    console.log("migrate-race: " + n + " processes; " + applied.n + " migrations applied (" + applied.d + " distinct, journal " + journal + "), " + registry.n + " in the registry");
    if (applied.n !== journal || applied.d !== journal || registry.n !== journal) failed = true;
  } finally {
    await db.end();
  }
} finally {
  await admin.query('DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)').catch((e) => console.error("migrate-race: couldn't drop " + name + ": " + e.message));
  await admin.end();
}
if (failed) {
  console.error("migrate-race: FAILED");
  process.exit(1);
}
console.log("migrate-race: ok");
