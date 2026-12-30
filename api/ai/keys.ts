// The Claude API keys (docs/work/ai-layer.md §2, batch 5): a person's own, and what is left of the
// organisation's (list and delete only). Sealed with the credential keys
// (scopes ai:user:<id> and ai:org:<id>, api/queries/sealedValues.ts); only their last four
// characters are ever shown or audited. A key is tested with the Models API before it is kept.
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import { aiOrgKeys, aiUserSettings } from "@db/schema";
import { getDb } from "../queries/connection";
import { openFor, sealFor } from "../lib/crypto";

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

/** An organisation key stored before 0.3.7: nothing uses one any more; it stays until deleted. */
export async function storedOrgKeys(): Promise<{ id: number; name: string; last4: string }[]> {
  return getDb().select({ id: aiOrgKeys.id, name: aiOrgKeys.name, last4: aiOrgKeys.keyLast4 }).from(aiOrgKeys).orderBy(asc(aiOrgKeys.name));
}

/** One deleted, its key with it; what it was, or null when there is none. */
export async function deleteOrgKey(id: number) {
  const [row] = await getDb().delete(aiOrgKeys).where(eq(aiOrgKeys.id, id)).returning({ id: aiOrgKeys.id, name: aiOrgKeys.name, last4: aiOrgKeys.keyLast4 });
  return row ?? null;
}
