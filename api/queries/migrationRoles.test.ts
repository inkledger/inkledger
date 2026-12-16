import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { env, roleRunsBackground, type ServerRole } from "../lib/env";
import { readMigrations } from "./migrationCompat";

// One database kept on disk across the starts, as each role finds it after the one before.
const dir = mkdtempSync(path.join(tmpdir(), "ikl-roles-"));
const folder = path.resolve(process.cwd(), "drizzle");
const scratch: string[] = [dir];
const saved = { role: env.role, ownsDb: env.ownsDb, isProduction: env.isProduction, credentialsKey: env.credentialsKey, databaseUrl: env.databaseUrl };
env.databaseUrl = "pglite:" + dir;

/** This build's migrations plus the next version's, in a folder of their own (MIGRATIONS_DIR). */
function nextVersion(...sqls: string[]): string {
  const next = mkdtempSync(path.join(tmpdir(), "ikl-next-"));
  scratch.push(next);
  cpSync(folder, next, { recursive: true });
  const file = path.join(next, "meta", "_journal.json");
  const j = JSON.parse(readFileSync(file, "utf8")) as { entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[] };
  const last = j.entries.reduce((max, e) => Math.max(max, e.when), 0);
  sqls.forEach((sql, i) => {
    const tag = String(9990 + i) + "_next";
    writeFileSync(path.join(next, tag + ".sql"), sql);
    j.entries.push({ idx: j.entries.length, version: "7", when: last + 1000 * (i + 1), tag, breakpoints: true });
  });
  writeFileSync(file, JSON.stringify(j));
  return next;
}

function as(role: ServerRole, production: boolean) {
  env.role = role;
  env.ownsDb = roleRunsBackground(role);
  env.isProduction = production;
}

const setting = async (key: string) => {
  const { q } = await import("./connection");
  return (await q<{ value: string }>("SELECT value FROM server_settings WHERE key = ?", key))[0]?.value ?? null;
};
const registry = async () => {
  const { q } = await import("./connection");
  return q<{ tag: string; compatible: boolean }>("SELECT tag, compatible FROM migration_compat WHERE tag LIKE '999%' ORDER BY tag");
};
const noWait = { timeoutMs: 4, everyMs: 2, sleep: async () => {} };

const thing = (n: number) => 'CREATE TABLE "next_thing_' + n + '" ("id" integer PRIMARY KEY, "user_id" integer REFERENCES "users"("id") ON DELETE cascade);';
const breaking = 'ALTER TABLE "settings" DROP COLUMN "agent_activity";';

describe("migrating, by role", () => {
  afterEach(async () => {
    await (await import("./connection")).closeDb();
    Object.assign(env, saved, { databaseUrl: "pglite:" + dir });
    delete process.env.MIGRATIONS_DIR;
  });
  afterAll(() => {
    env.databaseUrl = saved.databaseUrl;
    scratch.forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  it("all, outside production: migrates, runs the data steps, records the registry and its keys, marks nothing", async () => {
    as("all", false);
    const conn = await import("./connection");
    await conn.initDb();
    const { DATA_MIGRATIONS } = await import("./dataMigrations");
    expect(JSON.parse((await setting("data-migrations.done")) ?? "[]")).toEqual(DATA_MIGRATIONS.map((s) => s.id));
    expect(await conn.q("SELECT count(*)::int AS n FROM migration_compat")).toEqual([{ n: readMigrations(folder).length }]);
    expect(await setting("db.keys")).toMatch(/^v1:/);
    expect(await setting("db.owner")).toBeNull();
  }, 120_000);

  it("worker, in production: marks the database as production's", async () => {
    as("worker", true);
    const conn = await import("./connection");
    await conn.initDb();
    expect(JSON.parse((await setting("db.owner")) ?? "{}")).toMatchObject({ role: "production" });
  }, 120_000);

  it("web never migrates: it waits for the worker, and gives up saying so", async () => {
    as("web", true);
    process.env.MIGRATIONS_DIR = nextVersion(thing(1));
    const conn = await import("./connection");
    await expect(conn.initDb({ workerWait: noWait })).rejects.toThrow(/Waiting for the worker to migrate: 9990_next still pending/);
  }, 120_000);

  it("web starts once the worker has migrated meanwhile, and writes nothing itself", async () => {
    as("web", true);
    const next = nextVersion(thing(1));
    process.env.MIGRATIONS_DIR = next;
    const conn = await import("./connection");
    const [m] = readMigrations(next).slice(-1);
    let waits = 0;
    // The worker of this version migrates during the web replica's first wait.
    const sleep = async () => {
      if (waits++ > 0) return;
      await conn.q(m!.sql);
      await conn.q("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (?, ?)", m!.hash, m!.when);
    };
    await expect(conn.initDb({ workerWait: { timeoutMs: 60_000, everyMs: 1_000, sleep } })).resolves.toBeDefined();
    expect(waits).toBe(1);
    expect(await registry()).toEqual([]);
  }, 120_000);

  it("canary: applies a compatible migration and records it; refuses a breaking one; refuses other keys before changing anything", async () => {
    as("canary", true);
    process.env.MIGRATIONS_DIR = nextVersion(thing(1), thing(2));
    const conn = await import("./connection");
    const keysBefore = await conn.initDb().then(() => setting("db.keys"));
    expect(await registry()).toEqual([
      { tag: "9990_next", compatible: true },
      { tag: "9991_next", compatible: true },
    ]);
    await conn.closeDb();

    process.env.MIGRATIONS_DIR = nextVersion(thing(1), thing(2), breaking);
    await expect(conn.initDb()).rejects.toThrow(/canary applies only migrations the running version can live with; not compatible: 9992_next/);

    // Another CREDENTIALS_KEY: what it sealed, production couldn't open. Nothing applied, nothing sealed again.
    process.env.MIGRATIONS_DIR = nextVersion(thing(1), thing(2), thing(3));
    env.credentialsKey = "e".repeat(64);
    await expect(conn.initDb()).rejects.toThrow(/differ from the owner's/);
    env.credentialsKey = saved.credentialsKey;
    await conn.initDb();
    expect((await registry()).map((r) => r.tag)).toEqual(["9990_next", "9991_next", "9992_next"]);
    expect(await setting("db.keys")).toBe(keysBefore);
  }, 120_000);

  it("the owner of the version before starts on the database the canary moved ahead", async () => {
    as("worker", true);
    const conn = await import("./connection");
    await expect(conn.initDb()).resolves.toBeDefined();
  }, 120_000);
});
