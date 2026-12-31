import path from "node:path";
import pg from "pg";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { env, positiveNumber } from "../lib/env";
import * as schema from "@db/schema";
import * as relations from "@db/relations";
import { DATA_MIGRATIONS, pendingDataMigrations, runDataMigrations } from "./dataMigrations";
import { resealCredentials } from "./credentials";
import { keyFingerprint } from "../lib/crypto";
import { readManifest, readMigrations, type CompatManifest, type MigrationFile } from "./migrationCompat";
import {
  guardMigrations,
  keysDifferFromOwner,
  markProductionDb,
  productionDbOfAnotherProcess,
  readJournal,
  recordKeyFingerprint,
  recordMigrations,
  type GuardOptions,
  type RawQuery,
} from "./migrationGuard";
import { closeListener, PG_POOL_MAX } from "../lib/pgListen";

const fullSchema = { ...schema, ...relations };

/** The app's database: Postgres (shared by the container and the dev server), PGlite in tests. */
export type Db = PgDatabase<PgQueryResultHKT, typeof fullSchema>;
/** A transaction under way, as db.transaction hands it over. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** The database, or a transaction under way. */
export type DbOrTx = Db | Tx;

// Epoch milliseconds live in bigint columns, and sum()/count() return
// bigint/numeric: read them as numbers (all well below 2^53).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

/** drizzle-kit migrations (db/schema.ts → drizzle/); next to dist/ in the image. */
export function migrationsFolder(): string {
  return process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), "drizzle");
}

/** When the newest migration this build knows was made (its journal's `when`). */
export function newestMigration(): number {
  return readJournal(migrationsFolder()).at(-1)?.when ?? 0;
}

let instance: Db | undefined;
let close: (() => Promise<void>) | undefined;
let pending: Promise<Db> | undefined;
let remigrate: (() => Promise<void>) | undefined;
/** The Postgres pool (none under PGlite), for /api/metrics. */
let livePool: pg.Pool | undefined;

/** The pool's connections now: open, idle, and requests waiting for one; null without a pool (PGlite). */
export function poolStats(): { total: number; idle: number; waiting: number } | null {
  return livePool ? { total: livePool.totalCount, idle: livePool.idleCount, waiting: livePool.waitingCount } : null;
}

type Opened = { db: Db; close: () => Promise<void>; migrate: () => Promise<void> };

/** How long a web replica waits for the worker to migrate before it gives up (tests make the wait instant). */
export type WorkerWait = { timeoutMs: number; everyMs: number; sleep: (ms: number) => Promise<void> };

/**
 * reseal: false leaves connection secrets as they are at start (cli.ts keys-status and a reseal dry run only look).
 * workerWait: a web replica's wait for the worker (tests only).
 */
type OpenOptions = { reseal?: boolean; workerWait?: WorkerWait };

/** One connection holding the migration lock, and drizzle's migrator on that connection. */
type Session = { query: RawQuery; schemaUp: () => Promise<unknown> };
type Locked = <T>(fn: (session: Session) => Promise<T>) => Promise<T>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const WORKER_WAIT: WorkerWait = { timeoutMs: 120_000, everyMs: 2_000, sleep };

/** This process's part in migrating, read when it migrates (a test may change env in between). */
function roleOf(): GuardOptions {
  return { production: env.isProduction, ownsDb: env.ownsDb, canary: env.role === "canary", allowProductionDb: env.allowMigrateProductionDb };
}

/**
 * A web replica never migrates: it waits for the worker to apply this version's migrations and data
 * steps, then starts; past the wait it refuses, saying what it waits for.
 */
async function waitForWorker(db: Db, query: RawQuery, migrations: MigrationFile[], manifest: CompatManifest, wait: WorkerWait): Promise<void> {
  const who = roleOf();
  for (let waited = 0; ; waited += wait.everyMs) {
    const pending = await guardMigrations(query, migrations, who, manifest);
    // The data steps' record lives in a table the schema migrations make.
    const steps = pending.length === 0 ? await pendingDataMigrations(db) : [];
    if (pending.length === 0 && steps.length === 0) return;
    if (waited >= wait.timeoutMs) {
      const what = [...pending.map((m) => m.tag), ...steps].join(", ");
      throw new Error(
        "Waiting for the worker to migrate: " + what + " still pending after " + Math.round(wait.timeoutMs / 1000) + " s. " +
          "A web replica (INKLEDGER_ROLE=web) never migrates: start this version's worker (INKLEDGER_ROLE=worker) first."
      );
    }
    await wait.sleep(wait.everyMs);
  }
}

/**
 * Schema migrations (guarded: see migrationGuard.ts), then the data migrations, holding the
 * migration lock so two processes never migrate at once. Also run again after a restore replaced
 * the schema. Only the database's owner (INKLEDGER_ROLE all or worker) runs data steps and seals
 * credentials again, and only on a database no production server of another process marked; a
 * canary applies compatible migrations alone, and never starts with data steps pending or keys
 * other than the owner's.
 */
function migrator(db: Db, query: RawQuery, locked: Locked, { reseal = true, workerWait = WORKER_WAIT }: OpenOptions = {}) {
  return async () => {
    const folder = migrationsFolder();
    const migrations = readMigrations(folder);
    const manifest = readManifest(folder, migrations.map((m) => m.tag));
    const who = roleOf();
    if (!who.ownsDb && !who.canary) return waitForWorker(db, query, migrations, manifest, workerWait);
    await locked(async (session) => {
      await guardMigrations(session.query, migrations, who, manifest);
      const foreign = await productionDbOfAnotherProcess(session.query, who);
      if (who.canary) {
        // Checked before it changes anything: a canary that can't start applies nothing.
        const steps = await pendingDataMigrations(db).catch(() => DATA_MIGRATIONS.map((s) => s.id));
        if (steps.length > 0) throw new Error("A canary never runs data migrations, and this version's are pending: " + steps.join(", ") + ". Deploy it with the whole stack instead.");
        const keys = await keysDifferFromOwner(session.query, keyFingerprint());
        if (keys) throw new Error("This canary can't share the database: " + keys + ".");
      }
      await session.schemaUp();
      if (!foreign || who.canary) await recordMigrations(session.query, migrations, manifest);
      if (who.production && who.ownsDb) await markProductionDb(session.query);
      if (!who.ownsDb || foreign) {
        const steps = await pendingDataMigrations(db);
        if (steps.length > 0) {
          throw new Error(
            "Refusing to run " + steps.length + " data migration(s) (" + steps.join(", ") + ") on a production database from a non-production process. " +
              "Point DATABASE_URL at a dev database, or set ALLOW_MIGRATE_PRODUCTION_DB=1."
          );
        }
        return;
      }
      await runDataMigrations(db);
      if (reseal) {
        const resealed = await resealCredentials(db);
        if (resealed > 0) console.log("[credentials] " + resealed + " connection secret(s) sealed again with the current key");
      }
      await recordKeyFingerprint(session.query, keyFingerprint());
    });
  };
}

/** The advisory lock every process migrating this database takes (advisory locks are per database). */
const MIGRATE_LOCK = "select pg_try_advisory_lock(hashtext('ikl-migrate')) as ok";
const MIGRATE_UNLOCK = "select pg_advisory_unlock(hashtext('ikl-migrate'))";
/** How long a start waits for another process's migration before it gives up (MIGRATE_LOCK_WAIT_MS: scripts/migrate-race.mjs shortens it). */
const lockWaitMs = () => positiveNumber(process.env.MIGRATE_LOCK_WAIT_MS, 300_000);

/**
 * Runs fn on a connection of its own holding the migration lock. The schema migration there gives
 * up on a table lock held past 5 s (a long query on a busy table) instead of stalling every
 * request behind it: the start fails and the next one tries again.
 */
function pgLocked(pool: pg.Pool, migrate: (client: pg.PoolClient) => Promise<unknown>): Locked {
  return async (fn) => {
    const client = await pool.connect();
    let locked = false;
    let broken = false;
    try {
      for (const started = Date.now(); ; ) {
        const { rows } = await client.query<{ ok: boolean }>(MIGRATE_LOCK);
        if (rows[0]?.ok) {
          locked = true;
          break;
        }
        if (Date.now() - started >= lockWaitMs()) {
          throw new Error("Another process has been migrating this database for over " + lockWaitMs() / 1000 + " s (advisory lock ikl-migrate): see its log, then start again.");
        }
        await sleep(1_000);
      }
      const query: RawQuery = (text, params) => client.query(text, params);
      return await fn({
        query,
        schemaUp: async () => {
          await client.query("set lock_timeout = '5s'");
          try {
            return await migrate(client);
          } catch (e) {
            if ((e as { code?: string }).code === "55P03") throw new Error("A migration waited over 5 s for a table lock (a long query holds it): start again once it is done", { cause: e });
            throw e;
          } finally {
            await client.query("reset lock_timeout");
          }
        },
      });
    } finally {
      if (locked) await client.query(MIGRATE_UNLOCK).catch(() => (broken = true));
      // A connection whose unlock failed is closed: the lock goes with its session.
      client.release(broken);
    }
  };
}

/**
 * A pool whose process stays up when Postgres restarts. pg says a lost connection with an "error" event, on
 * the pool for an idle one and on the client for one in use, and node ends a process where nobody hears it.
 * The queries under way still fail, and the pool opens a new connection for the next ones.
 */
export function outlivesPostgres(pool: pg.Pool): pg.Pool {
  pool.on("error", (e) => console.error("[db] connection lost:", e.message));
  // One in use tells its query too: nothing more to say.
  pool.on("connect", (client) => client.on("error", () => undefined));
  return pool;
}

async function open(url: string, options: OpenOptions): Promise<Opened> {
  // Under the tests only an in-process database: a test must never write to a real one.
  if (process.env.VITEST && !(url === ":memory:" || url.startsWith("pglite:"))) {
    throw new Error("Tests may only use an in-process database, not " + url.replace(/\/\/[^@]*@/, "//***@"));
  }
  // Tests: an in-process Postgres (":memory:" kept for the existing test setup).
  if (url === ":memory:" || url.startsWith("pglite:")) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const dir = url.startsWith("pglite:") && url !== "pglite:memory" ? url.slice("pglite:".length) : undefined;
    const client = new PGlite({ dataDir: dir, extensions: { pg_trgm }, parsers: { 20: (v: string) => Number(v), 1700: (v: string) => Number(v) } });
    const db = drizzle(client, { schema: fullSchema }) as unknown as Db;
    const query: RawQuery = (text, params) => client.query(text, params);
    // One connection, one process: nothing to lock against.
    const locked: Locked = (fn) => fn({ query, schemaUp: () => migrate(drizzle(client), { migrationsFolder: migrationsFolder() }) });
    return { db, close: () => client.close(), migrate: migrator(db, query, locked, options) };
  }
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");
  const pool = outlivesPostgres(new pg.Pool({ connectionString: url, max: PG_POOL_MAX }));
  livePool = pool;
  const db = drizzle(pool, { schema: fullSchema }) as unknown as Db;
  const query: RawQuery = (text, params) => pool.query(text, params);
  const locked = pgLocked(pool, (client) => migrate(drizzle(client), { migrationsFolder: migrationsFolder() }));
  return { db, close: () => pool.end(), migrate: migrator(db, query, locked, options) };
}

/** Connects and applies pending migrations (once). The server awaits it at start. */
export function initDb(options: OpenOptions = {}): Promise<Db> {
  if (instance) return Promise.resolve(instance);
  pending ??= open(env.databaseUrl, options).then(async (o) => {
    instance = o.db;
    close = o.close;
    remigrate = o.migrate;
    // Migrated with the handle already set: data steps use the app's own queries.
    // A failed step closes it again, so nothing runs on a half-migrated database.
    try {
      await o.migrate();
    } catch (e) {
      await closeDb();
      throw e;
    }
    return o.db;
  });
  return pending;
}

/** Applies pending schema and data migrations again (after a restore replaced the schema). */
export async function migrateDb(): Promise<void> {
  await remigrate?.();
}

/** A write a unique index refused (Postgres 23505, bare or wrapped by drizzle). */
export const uniqueViolation = (error: unknown) =>
  (error as { code?: string }).code === "23505" || (error as { cause?: { code?: string } }).cause?.code === "23505";

/** What pg says of a connection that went without a code of its own (Postgres stopped under a query, or under a transaction). */
const CONNECTION_LOST = /^(Connection terminated|Client has encountered a connection error)/;
/** Postgres stopping, crashed or still starting (57P01-57P03), a connection of its own that failed (08xxx), or nobody at its address. */
const DB_GONE_CODES = /^(57P0[123]|08\w{3}|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE)$/;

/**
 * Whether it failed because the database doesn't answer, not because of what was asked of it. Another
 * service out of reach has the same socket codes: under fetch's TypeError, never the database's.
 */
export function databaseGone(error: unknown): boolean {
  let e = error;
  for (let i = 0; i < 6 && e instanceof Error && !(e instanceof TypeError); i++) {
    const { code } = e as { code?: unknown };
    if ((typeof code === "string" && DB_GONE_CODES.test(code)) || CONNECTION_LOST.test(e.message)) return true;
    e = e.cause;
  }
  return false;
}

export function getDb(): Db {
  if (!instance) throw new Error("Database not initialized: await initDb() at startup");
  return instance;
}

/** Liveness probe: a trivial query. */
export async function pingDb(): Promise<boolean> {
  try {
    await getDb().execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

/** Delete expired sessions; returns how many were removed. */
export async function purgeExpiredSessions(): Promise<number> {
  const gone = await getDb()
    .delete(schema.sessions)
    .where(sql`${schema.sessions.expiresAt} <= ${Date.now()}`)
    .returning({ id: schema.sessions.id });
  return gone.length;
}

/** Close the connections (graceful shutdown). */
export async function closeDb() {
  const c = close;
  instance = undefined;
  pending = undefined;
  close = undefined;
  remigrate = undefined;
  livePool = undefined;
  await Promise.all([c?.(), closeListener()]);
}

/** Test helper: a fresh, migrated database (DATABASE_URL=":memory:"). */
export async function resetDbForTests(): Promise<Db> {
  await closeDb();
  return initDb();
}

/**
 * Test helper: raw SQL with "?" placeholders (as the tests were written for
 * SQLite), rows back. Never used by the app.
 */
export async function q<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
  let n = 0;
  const pgText = text.replace(/\?/g, () => `$${++n}`);
  const db = getDb() as unknown as { $client: { query: (t: string, p: unknown[]) => Promise<{ rows: T[] }> } };
  return (await db.$client.query(pgText, params)).rows;
}
