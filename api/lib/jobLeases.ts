// Leases on the database (job_leases): which process runs the background jobs (api/roles.ts), and
// its heartbeat, read by the replicas that don't (/api/ready).
import { and, eq, lt, or } from "drizzle-orm";
import { jobLeases } from "@db/schema";
import { getDb } from "../queries/connection";

/** The lease a worker holds while it runs the background jobs. */
export const BACKGROUND_LEASE = "background";
/** A lease not renewed for this long is free to take. */
export const LEASE_MS = 90_000;

/** Takes or renews the lease: true while this process holds it (it was free, expired, or already its own). */
export async function takeLease(name: string, holder: string, now = Date.now(), ms = LEASE_MS): Promise<boolean> {
  const row = { name, holder, until: new Date(now + ms), beatAt: new Date(now) };
  const [got] = await getDb()
    .insert(jobLeases)
    .values(row)
    .onConflictDoUpdate({
      target: jobLeases.name,
      set: { holder, until: row.until, beatAt: row.beatAt },
      setWhere: or(eq(jobLeases.holder, holder), lt(jobLeases.until, new Date(now))),
    })
    .returning({ holder: jobLeases.holder });
  return got?.holder === holder;
}

/** Gives the lease up (a clean stop): the next worker takes it at its next look, not after it expires. */
export async function releaseLease(name: string, holder: string): Promise<void> {
  await getDb().delete(jobLeases).where(and(eq(jobLeases.name, name), eq(jobLeases.holder, holder)));
}

/** The background jobs' heartbeat as web replicas see it: null when no worker ever held it. */
export async function backgroundBeat(): Promise<{ holder: string; until: number; beatAt: number } | null> {
  const [row] = await getDb().select().from(jobLeases).where(eq(jobLeases.name, BACKGROUND_LEASE)).limit(1);
  return row ? { holder: row.holder, until: row.until.getTime(), beatAt: row.beatAt.getTime() } : null;
}

