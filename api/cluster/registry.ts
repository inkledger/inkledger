// Every server process on one database (the Cluster page, docs/self-hosting.md "Behind nginx"):
// each writes its own row of server_processes at start and on a heartbeat, and deletes it at a clean
// stop. What only the process itself knows (its pool, its live event bus, its sync's last pass)
// travels in that row, so whichever replica answers the page tells every process. Times on the
// database's clock: hosts whose clocks disagree still agree on who went silent.
import os from "node:os";
import { and, eq, lt, sql } from "drizzle-orm";
import { serverProcesses } from "@db/schema";
import { getDb, poolStats } from "../queries/connection";
import { env, type ServerRole } from "../lib/env";
import { serverVersion } from "../lib/version";
import { serverBuild } from "../lib/appBuild";
import { busState } from "../lib/pgListen";
import { schedulerHeartbeat } from "../syncScheduler";
import { PROCESS_ID } from "../sync/state";

/** This process, as the job lease and the registry name it: the host and pid say who in a log, the id tells restarts apart. */
export const PROCESS_NAME = `${os.hostname()}:${process.pid}:${PROCESS_ID.slice(0, 8)}`;

/** How often a process writes its row. */
export const PROCESS_BEAT_MS = 15_000;
/** A row not written for this long (three beats) is a silent process: stopped without a word, or stuck. */
export const SILENT_MS = 45_000;
/** A silent row is purged after this long (by every process, on its beat: no worker of this version needed). */
export const PURGE_AFTER_MS = 10 * 60_000;
/** Every this many beats a process purges the rows silent past PURGE_AFTER_MS (about every 5 minutes). */
const PURGE_EVERY_BEATS = 20;

/** Now on the database's clock, in epoch milliseconds (the columns' unit). */
export const dbNow = sql`(extract(epoch from clock_timestamp()) * 1000)::bigint`;

/** What a process tells about itself (tests pass their own). */
export type ProcessFacts = {
  instance: string;
  role: ServerRole;
  version: string;
  build: string | null;
  commit: string | null;
  host: string;
  pid: number;
  /** How long it has been up: its start is written on the database's clock from this */
  uptimeMs: number;
  publicUrl: string | null;
  bus: "local" | "up" | "down";
  pool: { total: number; inUse: number } | null;
  /** How long ago its sync scheduler last passed, or null (written on the database's clock) */
  syncBeatAgoMs: number | null;
};

/** The commit the image was built from (Dockerfile: INKLEDGER_COMMIT), or null. */
const commitOf = (raw: string | undefined): string | null => {
  const v = (raw ?? "").trim();
  return /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : null;
};

/** This process, now. */
export function ownFacts(): ProcessFacts {
  const pool = poolStats();
  const sync = schedulerHeartbeat();
  return {
    instance: PROCESS_NAME,
    role: env.role,
    version: serverVersion(),
    build: serverBuild(),
    commit: commitOf(process.env.INKLEDGER_COMMIT),
    host: os.hostname(),
    pid: process.pid,
    uptimeMs: Math.round(process.uptime() * 1000),
    publicUrl: env.publicUrl,
    bus: busState(),
    pool: pool ? { total: pool.total, inUse: Math.max(0, pool.total - pool.idle) } : null,
    syncBeatAgoMs: sync ? Math.max(0, Date.now() - sync.at) : null,
  };
}

/** `ms` before the database's now. */
const dbAgo = (ms: number) => sql`${dbNow} - ${Math.max(0, Math.trunc(ms))}::bigint`;

// Set by the beat's stop: a beat already on its way doesn't write this process's row back after the
// stop deleted it.
let stopping = false;

/** Writes this process's row (made or renewed), seen now; its start is kept from the first write. */
export async function beatProcess(f: ProcessFacts = ownFacts()): Promise<void> {
  if (stopping && f.instance === PROCESS_NAME) return;
  const row = {
    role: f.role,
    version: f.version,
    build: f.build,
    commit: f.commit,
    host: f.host,
    pid: f.pid,
    seenAt: dbNow,
    publicUrl: f.publicUrl,
    bus: f.bus,
    poolTotal: f.pool?.total ?? null,
    poolInUse: f.pool?.inUse ?? null,
    syncBeatAt: f.syncBeatAgoMs === null ? null : dbAgo(f.syncBeatAgoMs),
  };
  await getDb()
    .insert(serverProcesses)
    .values({ instance: f.instance, startedAt: dbAgo(f.uptimeMs), ...row })
    .onConflictDoUpdate({ target: serverProcesses.instance, set: row });
}

/** This process's row gone (a clean stop): the page doesn't show it as silent. */
export async function dropProcess(instance = PROCESS_NAME): Promise<void> {
  await getDb().delete(serverProcesses).where(eq(serverProcesses.instance, instance));
}

/** Rows silent for longer than PURGE_AFTER_MS deleted; how many. */
export async function purgeSilentProcesses(afterMs = PURGE_AFTER_MS): Promise<number> {
  const gone = await getDb()
    .delete(serverProcesses)
    .where(lt(serverProcesses.seenAt, sql`${dbNow} - ${Math.trunc(afterMs)}::bigint`))
    .returning({ instance: serverProcesses.instance });
  return gone.length;
}

/** A row as the page reads it: its ages on the database's clock. */
export type ProcessRow = Omit<ProcessFacts, "role" | "bus"> & {
  role: string;
  bus: string;
  seenAgoMs: number;
};

/** Every row, the newest start first. */
export async function readProcesses(): Promise<ProcessRow[]> {
  const rows = await getDb()
    .select({
      instance: serverProcesses.instance,
      role: serverProcesses.role,
      version: serverProcesses.version,
      build: serverProcesses.build,
      commit: serverProcesses.commit,
      host: serverProcesses.host,
      pid: serverProcesses.pid,
      uptimeMs: sql<string | number>`${dbNow} - ${serverProcesses.startedAt}`,
      publicUrl: serverProcesses.publicUrl,
      bus: serverProcesses.bus,
      poolTotal: serverProcesses.poolTotal,
      poolInUse: serverProcesses.poolInUse,
      syncBeatAgoMs: sql<string | number | null>`${dbNow} - ${serverProcesses.syncBeatAt}`,
      seenAgoMs: sql<string | number>`${dbNow} - ${serverProcesses.seenAt}`,
    })
    .from(serverProcesses);
  return rows
    .map((r) => ({
      instance: r.instance,
      role: r.role,
      version: r.version,
      build: r.build,
      commit: r.commit,
      host: r.host,
      pid: r.pid,
      uptimeMs: Math.max(0, Number(r.uptimeMs)),
      publicUrl: r.publicUrl,
      bus: r.bus,
      pool: r.poolTotal === null || r.poolInUse === null ? null : { total: r.poolTotal, inUse: r.poolInUse },
      syncBeatAgoMs: r.syncBeatAgoMs === null ? null : Math.max(0, Number(r.syncBeatAgoMs)),
      seenAgoMs: Math.max(0, Number(r.seenAgoMs)),
    }))
    .sort((a, b) => a.uptimeMs - b.uptimeMs || a.instance.localeCompare(b.instance));
}

/**
 * Production's addresses as its processes wrote them, for a canary switched off to link to: the web
 * replicas' (and a single process's) first, then the worker's, the freshest first; none when no
 * process tells one (a production older than 0.3.2). As written: the reader checks them.
 */
export async function productionUrls(): Promise<string[]> {
  const rows = await getDb()
    .select({ url: serverProcesses.publicUrl })
    .from(serverProcesses)
    .where(and(sql`${serverProcesses.role} <> 'canary'`, sql`${serverProcesses.publicUrl} is not null`, sql`${serverProcesses.seenAt} >= ${dbNow} - ${PURGE_AFTER_MS}::bigint`))
    .orderBy(sql`(${serverProcesses.role} in ('web', 'all')) desc`, sql`${serverProcesses.seenAt} desc`)
    .limit(10);
  return rows.flatMap((r) => (r.url ? [r.url] : []));
}

export type Stop = () => Promise<void>;

/**
 * Writes this process's row now and every PROCESS_BEAT_MS (each beat also runs `onBeat`: the
 * canary's switch read again; every PURGE_EVERY_BEATS-th purges rows long silent). `first` settles
 * when the first beat did (written or failed, never rejects); `stop` ends the beat and deletes the row.
 */
export function startProcessBeat(o: { onBeat?: () => Promise<void> } = {}): { first: Promise<void>; stop: Stop } {
  stopping = false;
  let stopped = false;
  let beats = 0;
  let beating: Promise<void> = Promise.resolve();
  const warn = (what: string) => (e: unknown) => console.warn(`[cluster] ${what}: ${e instanceof Error ? e.message : String(e)}`);
  const beat = () => {
    beating = beating
      .then(async () => {
        if (stopped) return;
        await beatProcess();
        if (++beats % PURGE_EVERY_BEATS === 0) await purgeSilentProcesses().catch(warn("purge"));
        await o.onBeat?.();
      })
      .catch(warn("heartbeat"));
    return beating;
  };
  const first = beat();
  const timer = setInterval(() => void beat(), PROCESS_BEAT_MS);
  timer.unref?.();
  return {
    first,
    stop: async () => {
      stopped = true;
      stopping = true;
      clearInterval(timer);
      await beating;
      await dropProcess().catch(() => undefined);
    },
  };
}
