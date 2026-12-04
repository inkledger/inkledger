// The Claude API keys (docs/work/ai-layer.md §2, batch 5): a person's own, and the organisation's,
// named and assigned one per person, for issue planning only. Sealed with the credential keys
// (scopes ai:user:<id> and ai:org:<id>, api/queries/sealedValues.ts); only their last four
// characters are ever shown or audited. A key is tested with the Models API before it is kept.
import { z } from "zod";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { ACTIVE_STATUSES } from "@contracts/aiPlanning";
import type { AiOrgKeyView } from "@contracts/ai";
import { aiAnalyses, aiOrgKeyUsers, aiOrgKeys, aiUsageDaily, aiUserSettings, users } from "@db/schema";
import { getDb } from "../queries/connection";
import { openFor, sealFor } from "../lib/crypto";
import { finish } from "./planning/store";
import { monthOf } from "./usage";

export const personalScope = (userId: number) => `ai:user:${userId}`;
export const orgScope = (keyId: number) => `ai:org:${keyId}`;

/** An API key as pasted: printable, no spaces, of a plausible length. Never echoed back. */
export const apiKeySchema = z
  .string()
  .trim()
  .min(20)
  .max(300)
  .regex(/^[\x21-\x7e]+$/);

/** All that is ever shown of a key. */
export const last4 = (key: string) => key.slice(-4);

/** A sealed key opened, or null when no key opens it any more (keys-status says which). */
function opened(sealed: string | null | undefined, scope: string): string | null {
  if (!sealed) return null;
  try {
    return openFor(sealed, scope);
  } catch {
    return null;
  }
}

/** The person's own key, opened; null when there is none. */
export async function personalKeyOf(userId: number): Promise<string | null> {
  const [s] = await getDb().select({ sealed: aiUserSettings.sealedKey }).from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1);
  return opened(s?.sealed, personalScope(userId));
}

/** Whether the person has a key of their own (nothing opened). */
export async function hasPersonalKey(userId: number): Promise<boolean> {
  const [s] = await getDb().select({ sealed: aiUserSettings.sealedKey }).from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1);
  return Boolean(s?.sealed);
}

/** The person's own key kept (sealed), with when it last answered a test. */
export async function setPersonalKey(userId: number, key: string, now = new Date()): Promise<void> {
  const values = { sealedKey: sealFor(key, personalScope(userId)), keyLast4: last4(key), keyVerifiedAt: now, updatedAt: now };
  await getDb()
    .insert(aiUserSettings)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: aiUserSettings.userId, set: values });
}

/** The person's own key gone; returns its last four characters, if there was one. */
export async function removePersonalKey(userId: number): Promise<string | null> {
  const [before] = await getDb().select({ last4: aiUserSettings.keyLast4 }).from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1);
  await getDb().update(aiUserSettings).set({ sealedKey: null, keyLast4: null, keyVerifiedAt: null, updatedAt: new Date() }).where(eq(aiUserSettings.userId, userId));
  return before?.last4 ?? null;
}

/** The organisation key that pays for this person, opened; null when none is assigned, it is off, or no key opens it. */
export async function orgKeyFor(userId: number): Promise<{ id: number; key: string } | null> {
  const [row] = await getDb()
    .select({ id: aiOrgKeys.id, sealed: aiOrgKeys.sealedKey, disabled: aiOrgKeys.disabled })
    .from(aiOrgKeyUsers)
    .innerJoin(aiOrgKeys, eq(aiOrgKeys.id, aiOrgKeyUsers.orgKeyId))
    .where(eq(aiOrgKeyUsers.userId, userId))
    .limit(1);
  if (!row || row.disabled) return null;
  const key = opened(row.sealed, orgScope(row.id));
  return key ? { id: row.id, key } : null;
}

/** The organisation key assigned to this person, as they see it (its name, whether it is off). */
export async function orgKeyNameFor(userId: number): Promise<{ id: number; name: string; disabled: boolean } | null> {
  const [row] = await getDb()
    .select({ id: aiOrgKeys.id, name: aiOrgKeys.name, disabled: aiOrgKeys.disabled })
    .from(aiOrgKeyUsers)
    .innerJoin(aiOrgKeys, eq(aiOrgKeys.id, aiOrgKeyUsers.orgKeyId))
    .where(eq(aiOrgKeyUsers.userId, userId))
    .limit(1);
  return row ?? null;
}

/** Every organisation key, for Settings › AI: who it pays for, what it paid this month (never the key). */
export async function orgKeyViews(now = new Date()): Promise<AiOrgKeyView[]> {
  const month = monthOf(now);
  const [keys, assigned, spent] = await Promise.all([
    getDb().select().from(aiOrgKeys).orderBy(asc(aiOrgKeys.name)),
    getDb()
      .select({ keyId: aiOrgKeyUsers.orgKeyId, id: users.id, username: users.username, displayName: users.displayName })
      .from(aiOrgKeyUsers)
      .innerJoin(users, eq(users.id, aiOrgKeyUsers.userId))
      .orderBy(asc(users.username)),
    getDb()
      .select({ keyId: aiUsageDaily.orgKeyId, units: sql<number>`coalesce(sum(${aiUsageDaily.inputUnits} + ${aiUsageDaily.outputUnits}), 0)`.mapWith(Number) })
      .from(aiUsageDaily)
      .where(and(eq(aiUsageDaily.paidBy, "org"), sql`${aiUsageDaily.day} LIKE ${month + "-%"}`))
      .groupBy(aiUsageDaily.orgKeyId),
  ]);
  return keys.map((k) => ({
    id: k.id,
    name: k.name,
    last4: k.keyLast4,
    monthlyUnitCap: k.monthlyUnitCap,
    disabled: k.disabled,
    verifiedAt: k.keyVerifiedAt?.getTime() ?? null,
    createdAt: k.createdAt.getTime(),
    users: assigned.filter((a) => a.keyId === k.id).map((a) => ({ id: a.id, label: a.username || a.displayName || String(a.id) })),
    monthUnits: spent.find((s) => s.keyId === k.id)?.units ?? 0,
  }));
}

/** A new organisation key, sealed under its own id. */
export async function createOrgKey(input: { name: string; key: string; monthlyUnitCap: number | null; createdBy: number }, now = new Date()): Promise<number> {
  return getDb().transaction(async (tx) => {
    // The id first, so the key is sealed under it.
    const [row] = await tx
      .insert(aiOrgKeys)
      .values({ name: input.name, sealedKey: "", keyLast4: last4(input.key), monthlyUnitCap: input.monthlyUnitCap, keyVerifiedAt: now, createdBy: input.createdBy, createdAt: now, updatedAt: now })
      .returning({ id: aiOrgKeys.id });
    await tx.update(aiOrgKeys).set({ sealedKey: sealFor(input.key, orgScope(row.id)) }).where(eq(aiOrgKeys.id, row.id));
    return row.id;
  });
}

/** The key replaced (rotated): runs under way on the old one stop, they would fail on it. */
export async function rotateOrgKey(id: number, key: string, now = new Date()): Promise<number> {
  await getDb().update(aiOrgKeys).set({ sealedKey: sealFor(key, orgScope(id)), keyLast4: last4(key), keyVerifiedAt: now, updatedAt: now }).where(eq(aiOrgKeys.id, id));
  return stopRunsOf(id, "keyChanged");
}

/** The runs waiting or under way on a key, stopped (it changed, went off or away). */
export async function stopRunsOf(keyId: number, code: string): Promise<number> {
  const active = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(eq(aiAnalyses.orgKeyId, keyId), inArray(aiAnalyses.status, [...ACTIVE_STATUSES])));
  for (const run of active) await finish(run, "cancelled", code);
  return active.length;
}

/** Who a key pays for, set whole: people moved here from another key, the ones left out unassigned. */
export async function assignOrgKey(id: number, userIds: readonly number[]): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.delete(aiOrgKeyUsers).where(and(eq(aiOrgKeyUsers.orgKeyId, id), userIds.length ? notInArray(aiOrgKeyUsers.userId, [...userIds]) : sql`true`));
    for (const userId of userIds) {
      await tx.insert(aiOrgKeyUsers).values({ userId, orgKeyId: id }).onConflictDoUpdate({ target: aiOrgKeyUsers.userId, set: { orgKeyId: id } });
    }
  });
}
