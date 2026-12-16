import path from "node:path";
import pg from "pg";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { env } from "../lib/env";
import * as schema from "@db/schema";
import * as relations from "@db/relations";
import { pendingDataMigrations, runDataMigrations } from "./dataMigrations";
import { resealCredentials } from "./credentials";
import { guardMigrations, markProductionDb, productionDbOfAnotherProcess, readJournal, type RawQuery } from "./migrationGuard";
import { closeListener, PG_POOL_MAX } from "../lib/pgListen";

const fullSchema = { ...schema, ...relations };

/** The app's database: Postgres (shared by the container and the dev server), PGlite in tests. */
export type Db = PgDatabase<PgQueryResultHKT, typeof fullSchema>;

// Epoch milliseconds live in bigint columns, and sum()/count() return
// bigint/numeric: read them as numbers (all well below 2^53).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

/** drizzle-kit migrations (db/schema.ts → drizzle/); next to dist/ in the image. */
function migrationsFolder(): string {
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

/** reseal: false leaves connection secrets as they are at start (cli.ts keys-status and a reseal dry run only look). */
type OpenOptions = { reseal?: boolean };

/**
 * Schema migrations (guarded: see migrationGuard.ts), then the data
 * migrations. Also run again after a restore replaced the schema.
 */
function migrator(db: Db, query: RawQuery, schemaUp: () => Promise<unknown>, { reseal = true }: OpenOptions = {}) {
  return async () => {
    const folder = migrationsFolder();
    const who = { production: env.isProduction, allowProductionDb: env.allowMigrateProductionDb };
    await guardMigrations(query, readJournal(folder), who);
    const foreign = await productionDbOfAnotherProcess(query, who);
    await schemaUp();
    if (env.isProduction) await markProductionDb(query);
    if (foreign) {
      const steps = await pendingDataMigrations(db);
      if (steps.length > 0) {
        throw new Error(
          `Refusing to run ${steps.length} data migration(s) (${steps.join(", ")}) on a production database from a non-production process. ` +
            `Point DATABASE_URL at a dev database, or set ALLOW_MIGRATE_PRODUCTION_DB=1.`
        );
      }
      return;
    }
    await runDataMigrations(db);
    if (!reseal) return;
    const resealed = await resealCredentials(db);
    if (resealed > 0) console.log(`[credentials] ${resealed} connection secret(s) sealed again with the current key`);
  };
}

async function open(url: string, options: OpenOptions): Promise<Opened> {
  // Under the tests only an in-process database: a test must never write to a real one.
  if (process.env.VITEST && !(url === ":memory:" || url.startsWith("pglite:"))) {
    throw new Error(`Tests may only use an in-process database, not ${url.replace(/\/\/[^@]*@/, "//***@")}`);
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
    const up = migrator(db, query, () => migrate(drizzle(client), { migrationsFolder: migrationsFolder() }), options);
    return { db, close: () => client.close(), migrate: up };
  }
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");
  const pool = new pg.Pool({ connectionString: url, max: PG_POOL_MAX });
  livePool = pool;
  const db = drizzle(pool, { schema: fullSchema }) as unknown as Db;
  const query: RawQuery = (text, params) => pool.query(text, params);
  const up = migrator(db, query, () => migrate(drizzle(pool), { migrationsFolder: migrationsFolder() }), options);
  return { db, close: () => pool.end(), migrate: up };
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
