// What docker-update needs to know about a database's migrations around a swap: which ones the update
// applied, and whether the previous image can still run on the result. Rows are compared by created_at
// and hash (drizzle's own record), never by count; "compatible" is the registry's word for it
// (migration_compat, written by the image that migrated: api/queries/migrationCompat.ts).
// To classify a new image's pending migrations before swapping anything, ask that image:
//   docker compose run --rm --no-deps <app> node dist/cli.js migrations-compat --db
// (JSON: every migration with its verdict, and under "db" the pending ones and pendingCompatible).

const MISSING = /__drizzle_migrations" does not exist|schema "drizzle" does not exist/;

/**
 * The database's applied migrations, the registry and the data steps done (server_settings
 * data-migrations.done), through run(sql) → { status, stdout, stderr } (psql -At in the db
 * container). A database never migrated has none; null when they can't be read.
 */
export function readApplied(run) {
  const m = run("select created_at || ' ' || hash from drizzle.__drizzle_migrations order by created_at");
  if (m.status !== 0) return MISSING.test(m.stderr ?? "") ? { rows: [], registry: [], dataSteps: "" } : null;
  const d = run("select value from server_settings where key = 'data-migrations.done'");
  if (d.status !== 0 && !/server_settings" does not exist/.test(d.stderr ?? "")) return null;
  const dataSteps = d.status === 0 ? String(d.stdout ?? "").trim() : "";
  const rows = lines(m.stdout).map(([createdAt, hash]) => ({ createdAt: Number(createdAt), hash }));
  if (rows.some((r) => !Number.isFinite(r.createdAt) || !r.hash)) return null;
  const r = run("select created_at || ' ' || hash || ' ' || compatible from migration_compat");
  // A database from before 0.3.1 has no registry: nothing there is compatible.
  if (r.status !== 0) return /migration_compat" does not exist/.test(r.stderr ?? "") ? { rows, registry: [], dataSteps } : null;
  const registry = lines(r.stdout).map(([createdAt, hash, compatible]) => ({ createdAt: Number(createdAt), hash, compatible: compatible === "t" || compatible === "true" }));
  return { rows, registry, dataSteps };
}

const lines = (text) =>
  String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(" "));

/**
 * The migrations this update applied: rows there after and not before. With the new image's journal
 * (its migrations' when), only rows of its own count: what another process applied isn't the update's.
 */
export function migratedByUpdate(before, after, journalWhens) {
  const had = new Set(before.rows.map((r) => r.createdAt + " " + r.hash));
  return after.rows.filter((r) => !had.has(r.createdAt + " " + r.hash) && (!journalWhens || journalWhens.includes(r.createdAt)));
}

/**
 * Whether going back to the previous image must restore the dump first: when either reading failed
 * (unknown counts as migrated), when a data step ran (rows rewritten, which the previous image may
 * not read alike), or when the update applied a migration the registry doesn't call compatible with
 * the version before. Compatible ones alone leave a schema the previous image starts on.
 */
export function rollbackNeedsRestore(before, after, journalWhens) {
  if (!before || !after) return true;
  if (before.dataSteps !== after.dataSteps) return true;
  return migratedByUpdate(before, after, journalWhens).some((m) => !after.registry.some((c) => c.createdAt === m.createdAt && c.hash === m.hash && c.compatible));
}
