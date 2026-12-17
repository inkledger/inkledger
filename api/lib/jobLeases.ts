// Leases on the database (job_leases): which process runs the background jobs (api/roles.ts), and
// its heartbeat, read by the replicas that don't (/api/ready). Every time in them is the database's
// clock: hosts whose clocks disagree still agree on when a lease ran out.
import { and, eq, lt, or, sql } from "drizzle-orm";
import { jobLeases } from "@db/schema";
import { getDb } from "../queries/connection";

/** The lease a worker holds while it runs the background jobs. */
export const BACKGROUND_LEASE = "background";
/** A lease not renewed for this long is free to take. */
export const LEASE_MS = 90_000;

/** Now on the database's clock, in epoch milliseconds (the lease columns' unit). */
const dbNow = sql`(extract(epoch from clock_timestamp()) * 1000)::bigint`;

/** Takes or renews the lease: true while this process holds it (it was free, expired, or already its own). */
export async function takeLease(name: string, holder: string, ms = LEASE_MS): Promise<boolean> {
  const until = sql`${dbNow} + ${Math.trunc(ms)}::bigint`;
  const [got] = await getDb()
    .insert(jobLeases)
    .values({ name, holder, until, beatAt: dbNow })
    .onConflictDoUpdate({
      target: jobLeases.name,
      set: { holder, until, beatAt: dbNow },
      setWhere: or(eq(jobLeases.holder, holder), lt(jobLeases.until, dbNow)),
    })
    .returning({ holder: jobLeases.holder });
  return got?.holder === holder;
}

/** Gives the lease up (a clean stop): the next worker takes it at its next look, not after it expires. */
export async function releaseLease(name: string, holder: string): Promise<void> {
  await getDb().delete(jobLeases).where(and(eq(jobLeases.name, name), eq(jobLeases.holder, holder)));
}

/** The background jobs' heartbeat as web replicas see it: null when no worker holds it (none yet, or one stopped cleanly). */
export async function backgroundBeat(): Promise<{ holder: string; alive: boolean; ageSeconds: number } | null> {
  const [row] = await getDb()
    .select({
      holder: jobLeases.holder,
      alive: sql<boolean>`${jobLeases.until} >= ${dbNow}`,
      ageMs: sql<string | number>`${dbNow} - ${jobLeases.beatAt}`,
    })
    .from(jobLeases)
    .where(eq(jobLeases.name, BACKGROUND_LEASE))
    .limit(1);
  return row ? { holder: row.holder, alive: row.alive, ageSeconds: Math.max(0, Math.round(Number(row.ageMs) / 1000)) } : null;
}
