// The Cluster page's one read (cluster.status): the processes on this database, who runs the
// background jobs and what they are doing, where the schema stands, and the canary. Everything comes
// from the database (rows each process writes on its beat, api/cluster/registry.ts), so any replica
// answers the same; the answering process adds itself as it is now, never missing from what it says.
// A read writes nothing.
import { count, inArray, sql } from "drizzle-orm";
import { aiAnalyses, connectionSync } from "@db/schema";
import { getDb, migrationsFolder } from "../queries/connection";
import { classifyAll, readManifest, readMigrations, type Compat, type CompatManifest, type MigrationFile } from "../queries/migrationCompat";
import { schemaState, type RawQuery } from "../queries/migrationGuard";
import { backgroundBeat } from "../lib/jobLeases";
import { getBackupSettings, getBackupState, nextRun } from "../backup";
import { canaryEnabled } from "./canary";
import { ownFacts, readProcesses, SILENT_MS, type ProcessFacts, type ProcessRow } from "./registry";

export type ProcessView = Omit<ProcessRow, "seenAgoMs" | "uptimeMs" | "syncBeatAgoMs"> & {
  seenAgoSeconds: number;
  /** How long it has been up (on the database's clock) */
  uptimeSeconds: number;
  /** Not heard from for SILENT_MS: stopped without a word, or stuck */
  silent: boolean;
  /** The process answering this request */
  self: boolean;
  /** It runs the background jobs (role all, or the lease's holder) */
  runsJobs: boolean;
};

export type MigrationView = { tag: string; compat: Compat };

export type ClusterSnapshot = {
  processes: ProcessView[];
  /** Production's processes (not the canary) on more than one version or build, silent ones aside */
  mixedVersions: boolean;
  worker: {
    /** "single": a process of role all runs them, no lease; "lease": a worker holds it (or none does) */
    mode: "single" | "lease";
    holder: string | null;
    alive: boolean;
    beatAgeSeconds: number | null;
  };
  jobs: {
    planning: { queued: number; running: number };
    backup: { schedule: string; lastOkAt: number | null; lastErrorAt: number | null; nextAt: number | null };
    sync: { lastOkAt: number | null; running: number; failing: number; passAgeSeconds: number | null };
  };
  database: {
    head: MigrationView | null;
    /** The newest applied migrations of this build, newest first */
    recent: MigrationView[];
    /** This build's migrations not applied yet */
    pending: MigrationView[];
    /** Applied migrations this build doesn't know (a canary's newer ones), as the registry describes them */
    unknown: { tag: string | null; compatible: boolean }[];
    /** Connections in use / open, over every process that told them */
    pool: { inUse: number; total: number } | null;
  };
  /** null: no canary process on this database */
  canary: null | {
    enabled: boolean;
    processes: ProcessView[];
    /** Production's version, build and commit as its freshest process tells them; null when none tells (older than 0.3.2) */
    production: { version: string; build: string | null; commit: string | null } | null;
  };
};

const RECENT = 5;

let shipped: { migrations: MigrationFile[]; manifest: CompatManifest; verdicts: ReturnType<typeof classifyAll> } | undefined;
/** This build's migrations and their verdicts (worked out once: the files never change under a running process). */
function shippedMigrations() {
  if (!shipped) {
    const migrations = readMigrations(migrationsFolder());
    const manifest = readManifest(migrationsFolder(), migrations.map((m) => m.tag));
    shipped = { migrations, manifest, verdicts: classifyAll(migrations, manifest) };
  }
  return shipped;
}

/** schemaState's reads (none takes a parameter) on the app's own connection. */
const rawQuery: RawQuery = async (text, params) => {
  if (params?.length) throw new Error("cluster: no parameters expected");
  return (await getDb().execute(sql.raw(text))) as { rows: Record<string, unknown>[] };
};

async function databaseView(): Promise<Omit<ClusterSnapshot["database"], "pool">> {
  const { migrations, manifest, verdicts } = shippedMigrations();
  const state = await schemaState(rawQuery, migrations, manifest);
  const applied = verdicts.filter((m) => m.when <= state.head);
  const headKnown = verdicts.find((m) => m.when === state.head);
  const headAhead = state.ahead.find((a) => a.createdAt === state.head);
  const head: MigrationView | null = headKnown
    ? { tag: headKnown.tag, compat: headKnown.compat }
    : headAhead
      ? { tag: headAhead.tag ?? "?", compat: headAhead.compatible ? "compatible" : "breaking" }
      : null;
  return {
    head,
    recent: applied
      .slice(-RECENT)
      .reverse()
      .map((m) => ({ tag: m.tag, compat: m.compat })),
    pending: state.pending.map((m) => ({ tag: m.tag, compat: m.compat })),
    unknown: [...state.unknown, ...state.ahead].map((u) => ({ tag: u.tag, compatible: u.compatible })),
  };
}

async function jobsView(): Promise<ClusterSnapshot["jobs"]> {
  const db = getDb();
  const now = Date.now();
  const [runs, syncRow, settings, backup] = await Promise.all([
    db
      .select({ status: aiAnalyses.status, n: count() })
      .from(aiAnalyses)
      .where(inArray(aiAnalyses.status, ["queued", "running"]))
      .groupBy(aiAnalyses.status),
    db
      .select({
        lastOkAt: sql<number | string | null>`max(${connectionSync.lastOkAt})`,
        running: sql<number>`count(*) filter (where ${connectionSync.leaseUntil} > ${now})`,
        failing: sql<number>`count(*) filter (where ${connectionSync.failures} > 0)`,
      })
      .from(connectionSync),
    getBackupSettings(),
    getBackupState(),
  ]);
  const runCount = (s: string) => Number(runs.find((r) => r.status === s)?.n ?? 0);
  const sync = syncRow[0];
  return {
    planning: { queued: runCount("queued"), running: runCount("running") },
    backup: {
      schedule: settings.schedule,
      lastOkAt: backup.lastOkAt,
      lastErrorAt: backup.lastErrorAt,
      nextAt: nextRun(settings, new Date(now))?.getTime() ?? null,
    },
    sync: {
      lastOkAt: sync?.lastOkAt == null ? null : Number(sync.lastOkAt),
      running: Number(sync?.running ?? 0),
      failing: Number(sync?.failing ?? 0),
      passAgeSeconds: null,
    },
  };
}

/** Production's processes on more than one version or build (silent ones and the canary aside). */
export function mixedVersions(processes: readonly Pick<ProcessView, "role" | "version" | "build" | "silent">[]): boolean {
  const live = processes.filter((p) => !p.silent && p.role !== "canary");
  return new Set(live.map((p) => `${p.version} ${p.build ?? ""}`)).size > 1;
}

/** The processes as the rows tell them, the answering one as it is now (`self`: tests pass their own). */
export async function processRows(self: ProcessFacts = ownFacts()): Promise<ProcessRow[]> {
  const rows = await readProcesses();
  const own = rows.find((r) => r.instance === self.instance);
  // Answering: alive now, whatever its last beat said (and there before its first beat landed).
  const now: ProcessRow = { ...self, seenAgoMs: 0, uptimeMs: own ? Math.max(own.uptimeMs, self.uptimeMs) : self.uptimeMs };
  return [now, ...rows.filter((r) => r.instance !== self.instance)];
}

/** How many processes beat on this database, and how many went silent: Settings' summary, one light read. */
export async function processCount(self?: ProcessFacts): Promise<{ live: number; silent: number }> {
  const rows = await processRows(self);
  const silent = rows.filter((r) => r.seenAgoMs >= SILENT_MS).length;
  return { live: rows.length - silent, silent };
}

/** The snapshot, read now. `self` is the answering process (tests pass their own). */
export async function clusterSnapshot(o: { self?: ProcessFacts } = {}): Promise<ClusterSnapshot> {
  const facts = o.self ?? ownFacts();
  const self = facts.instance;
  const [rows, lease, database, jobs, canaryOn] = await Promise.all([processRows(facts), backgroundBeat(), databaseView(), jobsView(), canaryEnabled()]);
  const single = rows.find((r) => r.role === "all" && r.seenAgoMs < SILENT_MS);
  const holder = single ? single.instance : lease?.holder ?? null;
  const processes: ProcessView[] = rows.map((r) => ({
    instance: r.instance,
    role: r.role,
    version: r.version,
    build: r.build,
    commit: r.commit,
    host: r.host,
    pid: r.pid,
    publicUrl: r.publicUrl,
    bus: r.bus,
    pool: r.pool,
    seenAgoSeconds: Math.round(r.seenAgoMs / 1000),
    uptimeSeconds: Math.round(r.uptimeMs / 1000),
    silent: r.seenAgoMs >= SILENT_MS,
    self: r.instance === self,
    runsJobs: r.instance === holder && (single !== undefined || lease?.alive === true),
  }));
  const runner = rows.find((r) => r.instance === processes.find((p) => p.runsJobs)?.instance);
  const worker: ClusterSnapshot["worker"] = single
    ? { mode: "single", holder, alive: true, beatAgeSeconds: Math.round(single.seenAgoMs / 1000) }
    : { mode: "lease", holder, alive: lease?.alive ?? false, beatAgeSeconds: lease?.ageSeconds ?? null };
  const pools = processes.filter((p) => !p.silent && p.pool !== null);
  const canaries = processes.filter((p) => p.role === "canary");
  const prod = processes.find((p) => p.role !== "canary" && !p.silent) ?? processes.find((p) => p.role !== "canary");
  return {
    processes,
    mixedVersions: mixedVersions(processes),
    worker,
    jobs: {
      ...jobs,
      sync: { ...jobs.sync, passAgeSeconds: runner?.syncBeatAgoMs == null ? null : Math.round(runner.syncBeatAgoMs / 1000) },
    },
    database: {
      ...database,
      pool: pools.length ? pools.reduce((s, p) => ({ inUse: s.inUse + (p.pool?.inUse ?? 0), total: s.total + (p.pool?.total ?? 0) }), { inUse: 0, total: 0 }) : null,
    },
    canary: canaries.length
      ? { enabled: canaryOn, processes: canaries, production: prod ? { version: prod.version, build: prod.build, commit: prod.commit } : null }
      : null,
  };
}
