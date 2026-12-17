import { readFileSync } from "node:fs";
import path from "node:path";
import { baselineWhen, classifyAll, type Classified, type CompatManifest, type MigrationFile } from "./migrationCompat";

/** Raw SQL on whichever client is open (node-postgres pool or PGlite): both answer { rows }. */
export type RawQuery = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * The setting a production server leaves on its database, so a dev server
 * never migrates it by accident. It names the database it was written in: a
 * production dump restored into a dev database doesn't carry the protection.
 */
const DB_OWNER_KEY = "db.owner";

/** The owner's fingerprint of its keys (keyFingerprint in lib/crypto.ts), for a canary to compare with its own. */
const KEYS_KEY = "db.keys";

type Owner = { role: "production"; database: string };

type JournalEntry = { tag: string; when: number };

const NO_OVERRIDES: CompatManifest = { version: 1, overrides: {} };

/** The migrations this build ships (drizzle/meta/_journal.json), oldest first. */
export function readJournal(folder: string): JournalEntry[] {
  const raw = JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as { entries: JournalEntry[] };
  return [...raw.entries].sort((a, b) => a.when - b.when);
}

/** Postgres "no such table" or "no such schema": what a fresh database answers. */
const notThereYet = (e: unknown) => ["42P01", "3F000"].includes(String((e as { code?: unknown }).code));

/**
 * A query on something that may not exist yet (a fresh database): no rows then.
 * Any other failure (no permission, a timeout) is thrown: read as "not marked",
 * it would let a dev process migrate a production database.
 */
async function rowsOrNone(query: RawQuery, text: string, params?: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await query(text, params)).rows;
  } catch (e) {
    if (notThereYet(e)) return [];
    throw e;
  }
}

/** The production server's mark on this very database (see DB_OWNER_KEY). */
async function markedProduction(query: RawQuery): Promise<boolean> {
  const [owner] = await rowsOrNone(query, "select value from server_settings where key = '" + DB_OWNER_KEY + "'");
  const [here] = await rowsOrNone(query, "select current_database() as name");
  let marked: Partial<Owner> = {};
  try {
    marked = typeof owner?.value === "string" ? (JSON.parse(owner.value) as Partial<Owner>) : {};
  } catch {
    /* unreadable: not marked */
  }
  return marked.role === "production" && marked.database === here?.name;
}

export type GuardOptions = {
  /** NODE_ENV=production */
  production: boolean;
  /** The process owns the database (INKLEDGER_ROLE all or worker): it migrates, runs the data steps, seals again. */
  ownsDb: boolean;
  /** A canary: on production's database, it applies only migrations the version before can live with. */
  canary: boolean;
  /** Lets a non-production process migrate a production database anyway (ALLOW_MIGRATE_PRODUCTION_DB=1). */
  allowProductionDb: boolean;
};

/** A row of drizzle.__drizzle_migrations: when the migration was made (its journal's when) and its file's hash. */
export type Applied = { createdAt: number; hash: string };

/** The migrations the database has applied, oldest first (none on a fresh database). */
export async function appliedMigrations(query: RawQuery): Promise<Applied[]> {
  const rows = await rowsOrNone(query, "select created_at, hash from drizzle.__drizzle_migrations order by created_at");
  return rows.map((r) => ({ createdAt: Number(r.created_at), hash: String(r.hash) }));
}

/** The registry's rows (none before it exists): what each applied migration is to the version before it. */
async function registered(query: RawQuery): Promise<{ tag: string; hash: string; createdAt: number; compatible: boolean }[]> {
  const rows = await rowsOrNone(query, "select tag, hash, created_at, compatible from migration_compat");
  return rows.map((r) => ({ tag: String(r.tag), hash: String(r.hash), createdAt: Number(r.created_at), compatible: r.compatible === true }));
}

/** Where the database stands against this build's migrations. */
export type SchemaState = {
  head: number;
  /** Applied rows newer than every migration this build knows, as the registry describes them */
  ahead: { createdAt: number; tag: string | null; compatible: boolean }[];
  /**
   * Applied rows from 0.3.1 on that this build doesn't know yet aren't newer than its newest one
   * (a canary's migration that never shipped), as the registry describes them
   */
  unknown: { createdAt: number; tag: string | null; compatible: boolean }[];
  /** Migrations of this build from 0.3.1 on older than the newest applied one, yet never applied (drizzle would skip them for good) */
  skipped: string[];
  /** Migrations from 0.3.1 on applied from a file other than this build's (a migration edited after it shipped) */
  changed: string[];
  /** This build's migrations not applied yet, with their verdicts */
  pending: Classified[];
};

/**
 * The database's migrations against this build's. Hashes are compared only from the registry's own
 * migration on: older files were edited after they shipped (0007, 0010, 0021), so older databases
 * and dumps carry other hashes for them.
 */
export async function schemaState(query: RawQuery, migrations: readonly MigrationFile[], manifest: CompatManifest = NO_OVERRIDES): Promise<SchemaState> {
  const applied = await appliedMigrations(query);
  const head = applied.reduce((max, a) => Math.max(max, a.createdAt), 0);
  const newest = migrations.at(-1)?.when ?? 0;
  const baseline = baselineWhen(migrations);
  const whens = new Set(migrations.map((m) => m.when));
  const foreign = applied.filter((a) => a.createdAt > baseline && !whens.has(a.createdAt));
  const registry = foreign.length > 0 ? await registered(query) : [];
  const described = foreign.map((a) => {
    const known = registry.find((r) => r.createdAt === a.createdAt && r.hash === a.hash);
    return { createdAt: a.createdAt, tag: known?.tag ?? null, compatible: known?.compatible === true };
  });
  const ahead = described.filter((a) => a.createdAt > newest);
  const unknown = described.filter((a) => a.createdAt <= newest);
  const byWhen = new Map(applied.map((a) => [a.createdAt, a.hash]));
  // From the registry's migration on, as hashes: older journal entries had their when changed after they shipped.
  const skipped = migrations.filter((m) => m.when > baseline && m.when <= head && !byWhen.has(m.when)).map((m) => m.tag);
  const changed = migrations.filter((m) => m.when > baseline && byWhen.has(m.when) && byWhen.get(m.when) !== m.hash).map((m) => m.tag);
  const pending = classifyAll(migrations, manifest).filter((m) => m.when > head);
  return { head, ahead, unknown, skipped, changed, pending };
}

const named = (a: { createdAt: number; tag: string | null }) => a.tag ?? "a migration from " + new Date(a.createdAt).toISOString();

/**
 * Checked before migrating, holding the migration lock; returns what is pending. Refuses to start
 * when the database is ahead of this build by a migration the registry doesn't call compatible
 * (an older image on a schema it can't run against), when a migration older than the newest
 * applied one was never applied (drizzle would never apply it), or when one applied from 0.3.1 on
 * differs from this build's file. Refuses to migrate a production database from a dev or test
 * process (they used to share one: a dev start applied new migrations under the running production
 * server), and lets a canary apply only migrations the version before can live with.
 */
export async function guardMigrations(query: RawQuery, migrations: readonly MigrationFile[], opts: GuardOptions, manifest: CompatManifest = NO_OVERRIDES): Promise<Classified[]> {
  const state = await schemaState(query, migrations, manifest);
  const breakingAhead = state.ahead.filter((a) => !a.compatible);
  if (breakingAhead.length > 0) {
    const newest = migrations.at(-1)?.when ?? 0;
    throw new Error(
      "The database schema is newer than this build (applied migration from " + new Date(state.head).toISOString() + ", " +
        "newest known " + new Date(newest).toISOString() + "; not compatible with this version: " + breakingAhead.map(named).join(", ") + "). " +
        "Run a newer inkledger, or restore a backup taken with this version."
    );
  }
  const breakingUnknown = state.unknown.filter((a) => !a.compatible);
  if (breakingUnknown.length > 0) {
    throw new Error(
      "The database has migrations this build doesn't know (a canary's that never shipped?), not compatible with it: " + breakingUnknown.map(named).join(", ") + ". " +
        "Restore a backup taken before them, or run the version that made them."
    );
  }
  if (state.unknown.length > 0) console.warn("[migrations] the database has compatible migrations this build doesn't know (a canary's that never shipped?): " + state.unknown.map(named).join(", "));
  if (state.skipped.length > 0) {
    throw new Error(
      "Migrations older than the newest applied one were never applied: " + state.skipped.join(", ") + ". " +
        "drizzle applies only migrations newer than the last one applied, so these would never run: give them a later time (a new migration) and start again."
    );
  }
  if (state.changed.length > 0) {
    throw new Error("Applied migrations differ from this build's files: " + state.changed.join(", ") + ". A migration that shipped is never edited: put the change in a new one.");
  }
  const pending = state.pending;
  if (pending.length === 0) return pending;
  if (opts.canary) {
    const breaking = pending.filter((m) => m.compat === "breaking");
    if (breaking.length > 0) {
      throw new Error(
        "A canary applies only migrations the running version can live with; not compatible: " + breaking.map((m) => m.tag).join(", ") + ". " +
          "Deploy this version with the whole stack stopped (docker-update) instead of as a canary."
      );
    }
    return pending;
  }
  if (!opts.ownsDb || (opts.production && opts.ownsDb) || opts.allowProductionDb) return pending;
  if (await markedProduction(query)) {
    throw new Error(
      "Refusing to apply " + pending.length + " migration(s) (" + pending.map((e) => e.tag).join(", ") + ") to a production database " +
        "from a non-production process. Point DATABASE_URL at a dev database, or set ALLOW_MIGRATE_PRODUCTION_DB=1."
    );
  }
  return pending;
}

/**
 * A production database opened by a process that doesn't own it (a dev or test process, a
 * canary, a web replica): it may use it as it is, but runs no data step on it and seals none of
 * its secrets again (those are migrations too, and the owner's to run).
 */
export async function productionDbOfAnotherProcess(query: RawQuery, opts: GuardOptions): Promise<boolean> {
  if ((opts.production && opts.ownsDb && !opts.canary) || opts.allowProductionDb) return false;
  return markedProduction(query);
}

/** A production server marks its database as its own (after migrating, so the table exists). */
export async function markProductionDb(query: RawQuery): Promise<void> {
  const { rows } = await query("select current_database() as name");
  const name = rows[0]?.name;
  const owner: Owner = { role: "production", database: typeof name === "string" ? name : "" };
  await setting(query, DB_OWNER_KEY, JSON.stringify(owner));
}

async function setting(query: RawQuery, key: string, value: string): Promise<void> {
  await query(
    "insert into server_settings (key, value, updated_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at",
    [key, value, Date.now()]
  );
}

/**
 * The registry brought up to date by the process that migrated (every start, so one that stopped
 * right after migrating heals): each applied migration of this build not recorded yet, with its
 * verdict. Up to the registry's own migration they are breaking; one applied from another file
 * than this build's is too. A row recorded compatible that this build judges breaking (a stricter
 * classifier) is corrected; never the other way.
 */
export async function recordMigrations(query: RawQuery, migrations: readonly MigrationFile[], manifest: CompatManifest = NO_OVERRIDES): Promise<void> {
  const applied = await appliedMigrations(query);
  const rows = await registered(query);
  const known = new Set(rows.map((r) => r.createdAt));
  const verdicts = new Map(classifyAll(migrations, manifest).map((m) => [m.when, m]));
  for (const r of rows) {
    const m = verdicts.get(r.createdAt);
    if (r.compatible && m && (m.compat === "breaking" || r.hash !== m.hash)) await query("update migration_compat set compatible = false where tag = $1", [r.tag]);
  }
  for (const a of applied) {
    const m = verdicts.get(a.createdAt);
    if (!m || known.has(a.createdAt)) continue;
    await query("insert into migration_compat (tag, hash, created_at, compatible) values ($1, $2, $3, $4) on conflict (tag) do nothing", [
      m.tag,
      a.hash,
      a.createdAt,
      m.compat === "compatible" && a.hash === m.hash,
    ]);
  }
}

/** The owner records its keys' fingerprint, for a canary to check it holds the same keys. */
export const recordKeyFingerprint = (query: RawQuery, fingerprint: string): Promise<void> => setting(query, KEYS_KEY, fingerprint);

/**
 * Why a canary must not start with its keys, or null: its CREDENTIALS_KEY or SESSION_SECRET differ
 * from the owner's (what it sealed or signed, production couldn't open), or the owner never
 * recorded its fingerprint (one older than 0.3.1).
 */
export async function keysDifferFromOwner(query: RawQuery, fingerprint: string): Promise<string | null> {
  const [row] = await rowsOrNone(query, "select value from server_settings where key = $1", [KEYS_KEY]);
  if (typeof row?.value !== "string") return "the database's owner hasn't recorded its keys yet: start its worker on inkledger 0.3.1 or later first";
  return row.value === fingerprint ? null : "CREDENTIALS_KEY or SESSION_SECRET differ from the owner's: give the canary the same ones";
}
