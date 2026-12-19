// Device sign-ins under way (GitHub's and Microsoft's device code flows), in the database: the page
// polls through whichever replica answers, and every replica finds the same flow. The device code is
// sealed like any secret; a flow lives minutes and goes with the purge. Each poll claims its turn in
// one statement, so two polls at once (on one replica or two) ask the provider once.
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { deviceLoginFlows } from "@db/schema";
import { getDb } from "../queries/connection";
import { openFor, sealFor } from "./crypto";

export type DeviceProvider = "github" | "microsoft";

export type DeviceFlow = { id: string; userId: number; deviceCode: string; intervalMs: number; label: string };

const scopeOf = (id: string) => `device-login:${id}`;

/** A new flow kept (its code sealed); the user's oldest beyond `maxPerUser` and every expired one go. */
export async function saveDeviceLogin(
  provider: DeviceProvider,
  f: { userId: number; deviceCode: string; intervalMs: number; expiresAt: number; label?: string },
  maxPerUser: number,
  now = Date.now(),
): Promise<ReturnType<typeof randomUUID>> {
  const id = randomUUID();
  const db = getDb();
  // Created strictly after the user's newest: two starts in one millisecond still leave oldest first
  // (the id breaking a tie is random).
  const mineOf = and(eq(deviceLoginFlows.userId, f.userId), eq(deviceLoginFlows.provider, provider));
  const [newest] = await db.select({ at: deviceLoginFlows.createdAt }).from(deviceLoginFlows).where(mineOf).orderBy(desc(deviceLoginFlows.createdAt)).limit(1);
  const createdAt = Math.max(now, (newest?.at.getTime() ?? 0) + 1);
  await db.insert(deviceLoginFlows).values({
    id,
    provider,
    userId: f.userId,
    secretEnc: sealFor(f.deviceCode, scopeOf(id)),
    intervalMs: f.intervalMs,
    nextAt: new Date(now),
    expiresAt: new Date(f.expiresAt),
    label: f.label ?? "",
    createdAt: new Date(createdAt),
  });
  await db.delete(deviceLoginFlows).where(lt(deviceLoginFlows.expiresAt, new Date(now)));
  const mine = await db
    .select({ id: deviceLoginFlows.id })
    .from(deviceLoginFlows)
    .where(mineOf)
    .orderBy(asc(deviceLoginFlows.createdAt), asc(deviceLoginFlows.id));
  for (const old of mine.slice(0, Math.max(0, mine.length - maxPerUser))) await endDeviceLogin(old.id);
  return id;
}

export type Claimed = { kind: "go"; flow: DeviceFlow } | { kind: "wait"; retryInMs: number } | { kind: "expired" };

/**
 * The user's turn to ask the provider about a flow: taken now (its next turn pushed an interval
 * later) when due, or how long to wait, or gone (unknown, someone else's, expired).
 */
export async function claimDeviceLogin(provider: DeviceProvider, userId: number, id: string, now = Date.now()): Promise<Claimed> {
  const mineNow = and(eq(deviceLoginFlows.id, id), eq(deviceLoginFlows.userId, userId), eq(deviceLoginFlows.provider, provider));
  const [taken] = await getDb()
    .update(deviceLoginFlows)
    .set({ nextAt: sql`${now}::bigint + ${deviceLoginFlows.intervalMs}` })
    .where(and(mineNow, sql`${deviceLoginFlows.nextAt} <= ${now}`, sql`${deviceLoginFlows.expiresAt} >= ${now}`))
    .returning();
  if (taken) return { kind: "go", flow: { id, userId, deviceCode: openFor(taken.secretEnc, scopeOf(id)), intervalMs: taken.intervalMs, label: taken.label } };
  const [row] = await getDb().select().from(deviceLoginFlows).where(mineNow).limit(1);
  if (!row || row.expiresAt.getTime() < now) {
    if (row) await endDeviceLogin(id);
    return { kind: "expired" };
  }
  return { kind: "wait", retryInMs: Math.max(0, row.nextAt.getTime() - now) };
}

/** The provider asked to slow down: the new interval kept, the next turn that far away. */
export async function slowDeviceLogin(id: string, intervalMs: number, now = Date.now()): Promise<void> {
  await getDb().update(deviceLoginFlows).set({ intervalMs, nextAt: new Date(now + intervalMs) }).where(eq(deviceLoginFlows.id, id));
}

/** Signed in, refused or expired: the flow is over. */
export async function endDeviceLogin(id: string): Promise<void> {
  await getDb().delete(deviceLoginFlows).where(eq(deviceLoginFlows.id, id));
}

/** Expired flows (the purge). */
export async function purgeDeviceLogins(now = Date.now()): Promise<number> {
  const gone = await getDb().delete(deviceLoginFlows).where(lt(deviceLoginFlows.expiresAt, new Date(now))).returning({ id: deviceLoginFlows.id });
  return gone.length;
}
