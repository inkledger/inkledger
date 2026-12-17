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
/** A silent row is purged after this long (by whoever runs the background jobs). */
export const PURGE_AFTER_MS = 10 * 60_000;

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
  startedAt: number;
  publicUrl: string | null;
  bus: "local" | "up" | "down";
  pool: { total: number; inUse: number } | null;
  syncBeatAt: number | null;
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
    startedAt: Math.round(Date.now() - process.uptime() * 1000),
    publicUrl: env.publicUrl,
    bus: busState(),
    pool: pool ? { total: pool.total, inUse: Math.max(0, pool.total - pool.idle) } : null,
    syncBeatAt: sync?.at ?? null,
  };
}

/** Writes this process's row (made or renewed), seen now. */
export async function beatProcess(f: ProcessFacts = ownFacts()): Promise<void> {
  const row = {
    role: f.role,
    version: f.version,
    build: f.build,
    commit: f.commit,
    host: f.host,
    pid: f.pid,
    startedAt: new Date(f.startedAt),
    seenAt: dbNow,
    publicUrl: f.publicUrl,
    bus: f.bus,
    poolTotal: f.pool?.total ?? null,
    poolInUse: f.pool?.inUse ?? null,
    syncBeatAt: f.syncBeatAt === null ? null : new Date(f.syncBeatAt),
  };
  await getDb()
    .insert(serverProcesses)
    .values({ instance: f.instance, ...row })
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

/** A row as the page reads it: how long since it was seen, on the database's clock. */
export type ProcessRow = Omit<ProcessFacts, "startedAt" | "syncBeatAt" | "role" | "bus"> & {
  role: string;
  bus: string;
  startedAt: number;
  seenAgoMs: number;
  syncBeatAt: number | null;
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
      startedAt: serverProcesses.startedAt,
      publicUrl: serverProcesses.publicUrl,
      bus: serverProcesses.bus,
      poolTotal: serverProcesses.poolTotal,
      poolInUse: serverProcesses.poolInUse,
      syncBeatAt: serverProcesses.syncBeatAt,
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
      startedAt: r.startedAt.getTime(),
      publicUrl: r.publicUrl,
      bus: r.bus,
      pool: r.poolTotal === null || r.poolInUse === null ? null : { total: r.poolTotal, inUse: r.poolInUse },
      syncBeatAt: r.syncBeatAt?.getTime() ?? null,
      seenAgoMs: Math.max(0, Number(r.seenAgoMs)),
    }))
    .sort((a, b) => b.startedAt - a.startedAt || a.instance.localeCompare(b.instance));
}

/**
 * Production's address as its processes wrote it (the freshest non-canary row with one), for a
 * canary switched off to link to; null when none tells it (a production older than 0.3.2).
 */
export async function productionUrl(): Promise<string | null> {
  const [row] = await getDb()
    .select({ url: serverProcesses.publicUrl })
    .from(serverProcesses)
    .where(and(sql`${serverProcesses.role} <> 'canary'`, sql`${serverProcesses.publicUrl} is not null`, sql`${serverProcesses.seenAt} >= ${dbNow} - ${PURGE_AFTER_MS}::bigint`))
    .orderBy(sql`${serverProcesses.seenAt} desc`)
    .limit(1);
  return row?.url ?? null;
}

export type Stop = () => Promise<void>;

/**
 * Writes this process's row now and every PROCESS_BEAT_MS (each beat also runs `onBeat`: the
 * canary's switch read again); the returned stop ends the beat and deletes the row.
 */
export function startProcessBeat(o: { onBeat?: () => Promise<void> } = {}): Stop {
  let stopped = false;
  let beating: Promise<void> = Promise.resolve();
  const beat = () => {
    beating = beating
      .then(async () => {
        if (stopped) return;
        await beatProcess();
        await o.onBeat?.();
      })
      .catch((e: unknown) => console.warn(`[cluster] heartbeat: ${e instanceof Error ? e.message : String(e)}`));
  };
  beat();
  const timer = setInterval(beat, PROCESS_BEAT_MS);
  timer.unref?.();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await beating;
    await dropProcess().catch(() => undefined);
  };
}
