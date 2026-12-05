// Every value sealed with the credential keys, for cli.ts keys-status and
// reseal: which key opens each one, and sealing them again with the current
// key. Rows are read one at a time (mail copies can be tens of MB) and a write
// only lands when the value is still the one read (the running server may
// refresh a mailbox sign-in meanwhile).
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { aiDataSources, aiOrgKeys, aiRepositories, aiUserSettings, connections, ideaFiles, mailAccounts, mailCopies, serverSettings } from "@db/schema";
import {
  keyOfBytes,
  keyOfSealed,
  keyOfSecret,
  openBytesFor,
  openFor,
  openSecret,
  sealBytesFor,
  sealFor,
  sealSecret,
  sealingKeyName,
  type KeyCheck,
  type KeyName,
} from "../lib/crypto";
import type { Db } from "./connection";

type Column<P> = {
  name: string;
  /** Row ids, in a stable order */
  ids: (db: Db) => Promise<number[]>;
  /** The sealed value, or null when the row has none (or is gone) */
  read: (db: Db, id: number) => Promise<P | null>;
  check: (payload: P, id: number) => KeyCheck;
  /** Seals it again with the current key; false when the row changed since it was read */
  reseal: (db: Db, id: number, payload: P) => Promise<boolean>;
};

const mailScope = (userId: number) => `mail:${userId}`;

const encryptedSecret: Column<string> = {
  name: "connections.encrypted_secret",
  ids: async (db) => (await db.select({ id: connections.id }).from(connections).orderBy(asc(connections.id))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: connections.encryptedSecret }).from(connections).where(eq(connections.id, id)))[0]?.v ?? null,
  check: (v, id) => keyOfSecret(v, id),
  reseal: async (db, id, v) => {
    const [row] = await db.select({ status: connections.status }).from(connections).where(eq(connections.id, id));
    // Unreadable only because no key opened it: it opens now (as at every start, queries/credentials.ts).
    const readable = row?.status === "unreadable" ? { status: "ok" as const } : {};
    const done = await db
      .update(connections)
      .set({ encryptedSecret: sealSecret(openSecret(v, id).plain, id), ...readable })
      .where(and(eq(connections.id, id), eq(connections.encryptedSecret, v)))
      .returning({ id: connections.id });
    return done.length > 0;
  },
};

const webhookSecret: Column<string> = {
  name: "connections.webhook_secret",
  ids: async (db) =>
    (await db.select({ id: connections.id }).from(connections).where(isNotNull(connections.webhookSecret)).orderBy(asc(connections.id))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: connections.webhookSecret }).from(connections).where(eq(connections.id, id)))[0]?.v ?? null,
  check: (v, id) => keyOfSecret(v, id),
  reseal: async (db, id, v) =>
    (
      await db
        .update(connections)
        .set({ webhookSecret: sealSecret(openSecret(v, id).plain, id) })
        .where(and(eq(connections.id, id), eq(connections.webhookSecret, v)))
        .returning({ id: connections.id })
    ).length > 0,
};

const mailAccountSecret: Column<string> = {
  name: "mail_accounts.secret",
  ids: async (db) => (await db.select({ id: mailAccounts.userId }).from(mailAccounts).orderBy(asc(mailAccounts.userId))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: mailAccounts.secret }).from(mailAccounts).where(eq(mailAccounts.userId, id)))[0]?.v ?? null,
  check: (v, id) => keyOfSealed(v, mailScope(id)),
  reseal: async (db, id, v) =>
    (
      await db
        .update(mailAccounts)
        .set({ secret: sealFor(openFor(v, mailScope(id)), mailScope(id)) })
        .where(and(eq(mailAccounts.userId, id), eq(mailAccounts.secret, v)))
        .returning({ id: mailAccounts.userId })
    ).length > 0,
};

/** A Claude API key: a person's own (scope ai:user:<id>, api/ai/keys.ts). */
const aiUserKey: Column<string> = {
  name: "ai_user_settings.sealed_key",
  ids: async (db) =>
    (await db.select({ id: aiUserSettings.userId }).from(aiUserSettings).where(isNotNull(aiUserSettings.sealedKey)).orderBy(asc(aiUserSettings.userId))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: aiUserSettings.sealedKey }).from(aiUserSettings).where(eq(aiUserSettings.userId, id)))[0]?.v || null,
  check: (v, id) => keyOfSealed(v, `ai:user:${id}`),
  reseal: async (db, id, v) =>
    (
      await db
        .update(aiUserSettings)
        .set({ sealedKey: sealFor(openFor(v, `ai:user:${id}`), `ai:user:${id}`) })
        .where(and(eq(aiUserSettings.userId, id), eq(aiUserSettings.sealedKey, v)))
        .returning({ id: aiUserSettings.userId })
    ).length > 0,
};

/** A Claude API key: the organisation's (scope ai:org:<id>). */
const aiOrgKey: Column<string> = {
  name: "ai_org_keys.sealed_key",
  ids: async (db) => (await db.select({ id: aiOrgKeys.id }).from(aiOrgKeys).orderBy(asc(aiOrgKeys.id))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: aiOrgKeys.sealedKey }).from(aiOrgKeys).where(eq(aiOrgKeys.id, id)))[0]?.v || null,
  check: (v, id) => keyOfSealed(v, `ai:org:${id}`),
  reseal: async (db, id, v) =>
    (
      await db
        .update(aiOrgKeys)
        .set({ sealedKey: sealFor(openFor(v, `ai:org:${id}`), `ai:org:${id}`) })
        .where(and(eq(aiOrgKeys.id, id), eq(aiOrgKeys.sealedKey, v)))
        .returning({ id: aiOrgKeys.id })
    ).length > 0,
};

/** A repository's deploy key for issue planning (scope ai:repo:<id>, api/ai/repos/store.ts). */
const aiRepoKey: Column<string> = {
  name: "ai_repositories.sealed_private_key",
  ids: async (db) => (await db.select({ id: aiRepositories.id }).from(aiRepositories).orderBy(asc(aiRepositories.id))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: aiRepositories.sealedPrivateKey }).from(aiRepositories).where(eq(aiRepositories.id, id)))[0]?.v || null,
  check: (v, id) => keyOfSealed(v, `ai:repo:${id}`),
  reseal: async (db, id, v) =>
    (
      await db
        .update(aiRepositories)
        .set({ sealedPrivateKey: sealFor(openFor(v, `ai:repo:${id}`), `ai:repo:${id}`) })
        .where(and(eq(aiRepositories.id, id), eq(aiRepositories.sealedPrivateKey, v)))
        .returning({ id: aiRepositories.id })
    ).length > 0,
};

/** A data source's role password for issue planning (scope ai:db:<id>, api/ai/data/store.ts). */
const aiDataPassword: Column<string> = {
  name: "ai_data_sources.sealed_password",
  ids: async (db) => (await db.select({ id: aiDataSources.id }).from(aiDataSources).orderBy(asc(aiDataSources.id))).map((r) => r.id),
  read: async (db, id) => (await db.select({ v: aiDataSources.sealedPassword }).from(aiDataSources).where(eq(aiDataSources.id, id)))[0]?.v || null,
  check: (v, id) => keyOfSealed(v, `ai:db:${id}`),
  reseal: async (db, id, v) =>
    (
      await db
        .update(aiDataSources)
        .set({ sealedPassword: sealFor(openFor(v, `ai:db:${id}`), `ai:db:${id}`) })
        .where(and(eq(aiDataSources.id, id), eq(aiDataSources.sealedPassword, v)))
        .returning({ id: aiDataSources.id })
    ).length > 0,
};

/** Bytes columns: the scope needs the owner, read with the bytes. */
type Owned = { userId: number; bytes: Buffer };

const mailCopyScope = (userId: number, mailId: number) => `mailcopy:${userId}:${mailId}`;
const ideaFileScope = (userId: number, id: number) => `idea-file:${userId}:${id}`;

const mailCopySealed: Column<Owned> = {
  name: "mail_copies.sealed",
  ids: async (db) => (await db.select({ id: mailCopies.mailId }).from(mailCopies).orderBy(asc(mailCopies.mailId))).map((r) => r.id),
  read: async (db, id) => {
    const [row] = await db.select({ userId: mailCopies.userId, bytes: mailCopies.sealed }).from(mailCopies).where(eq(mailCopies.mailId, id));
    return row ? { userId: row.userId, bytes: Buffer.from(row.bytes) } : null;
  },
  check: (v, id) => keyOfBytes(v.bytes, mailCopyScope(v.userId, id)),
  reseal: async (db, id, v) => {
    const scope = mailCopyScope(v.userId, id);
    return (
      await db
        .update(mailCopies)
        .set({ sealed: sealBytesFor(openBytesFor(v.bytes, scope), scope) })
        .where(and(eq(mailCopies.mailId, id), eq(mailCopies.sealed, v.bytes)))
        .returning({ id: mailCopies.mailId })
    ).length > 0;
  },
};

const ideaFileData: Column<Owned> = {
  name: "idea_files.data",
  ids: async (db) => (await db.select({ id: ideaFiles.id }).from(ideaFiles).orderBy(asc(ideaFiles.id))).map((r) => r.id),
  read: async (db, id) => {
    const [row] = await db.select({ userId: ideaFiles.userId, bytes: ideaFiles.data }).from(ideaFiles).where(eq(ideaFiles.id, id));
    return row ? { userId: row.userId, bytes: Buffer.from(row.bytes) } : null;
  },
  check: (v, id) => keyOfBytes(v.bytes, ideaFileScope(v.userId, id)),
  reseal: async (db, id, v) => {
    const scope = ideaFileScope(v.userId, id);
    return (
      await db
        .update(ideaFiles)
        .set({ data: sealBytesFor(openBytesFor(v.bytes, scope), scope) })
        .where(and(eq(ideaFiles.id, id), eq(ideaFiles.data, v.bytes)))
        .returning({ id: ideaFiles.id })
    ).length > 0;
  },
};

/** The alert webhook (server_settings "alerts.webhook"): its URL and signing secret, sealed for "alerts:webhook". One row, id 1. */
type WebhookSetting = { url: string; secret: string; format: string };
const ALERTS_WEBHOOK = "alerts.webhook";
const ALERTS_SCOPE = "alerts:webhook";

const alertsWebhook: Column<WebhookSetting> = {
  name: "server_settings.alerts.webhook",
  ids: async (db) => ((await db.select({ v: serverSettings.value }).from(serverSettings).where(eq(serverSettings.key, ALERTS_WEBHOOK)))[0] ? [1] : []),
  read: async (db) => {
    const [row] = await db.select({ v: serverSettings.value }).from(serverSettings).where(eq(serverSettings.key, ALERTS_WEBHOOK));
    try {
      const s = row ? (JSON.parse(row.v) as WebhookSetting | null) : null;
      return s?.url && s.secret ? s : null;
    } catch {
      return null;
    }
  },
  // Both are sealed together: the URL's key says for both.
  check: (v) => {
    const url = keyOfSealed(v.url, ALERTS_SCOPE);
    const secret = keyOfSealed(v.secret, ALERTS_SCOPE);
    return url && secret ? { key: url.key, fresh: url.fresh && secret.fresh } : null;
  },
  reseal: async (db, _id, v) => {
    const next = JSON.stringify({ ...v, url: sealFor(openFor(v.url, ALERTS_SCOPE), ALERTS_SCOPE), secret: sealFor(openFor(v.secret, ALERTS_SCOPE), ALERTS_SCOPE) });
    const [row] = await db.select({ v: serverSettings.value }).from(serverSettings).where(eq(serverSettings.key, ALERTS_WEBHOOK));
    if (!row) return false;
    const was = JSON.parse(row.v) as WebhookSetting;
    if (was.url !== v.url || was.secret !== v.secret) return false;
    const done = await db
      .update(serverSettings)
      .set({ value: next, updatedAt: new Date() })
      .where(and(eq(serverSettings.key, ALERTS_WEBHOOK), eq(serverSettings.value, row.v)))
      .returning({ key: serverSettings.key });
    return done.length > 0;
  },
};

/** The off-site backup secret (server_settings "backup.offsite"), sealed for "backup:offsite". One row, id 1. */
type OffsiteSetting = { secret: string } & Record<string, unknown>;
const BACKUP_OFFSITE = "backup.offsite";
const OFFSITE_SCOPE = "backup:offsite";

const offsiteSecret: Column<OffsiteSetting> = {
  name: "server_settings.backup.offsite",
  ids: async (db) => ((await offsiteSecret.read(db, 1)) ? [1] : []),
  read: async (db) => {
    const [row] = await db.select({ v: serverSettings.value }).from(serverSettings).where(eq(serverSettings.key, BACKUP_OFFSITE));
    try {
      const s = row ? (JSON.parse(row.v) as OffsiteSetting | null) : null;
      return s && typeof s.secret === "string" && s.secret ? s : null;
    } catch {
      return null;
    }
  },
  check: (v) => keyOfSealed(v.secret, OFFSITE_SCOPE),
  reseal: async (db, _id, v) => {
    const next = JSON.stringify({ ...v, secret: sealFor(openFor(v.secret, OFFSITE_SCOPE), OFFSITE_SCOPE) });
    const [row] = await db.select({ v: serverSettings.value }).from(serverSettings).where(eq(serverSettings.key, BACKUP_OFFSITE));
    if (!row || (JSON.parse(row.v) as OffsiteSetting).secret !== v.secret) return false;
    const done = await db
      .update(serverSettings)
      .set({ value: next, updatedAt: new Date() })
      .where(and(eq(serverSettings.key, BACKUP_OFFSITE), eq(serverSettings.value, row.v)))
      .returning({ key: serverSettings.key });
    return done.length > 0;
  },
};

/** A column with its payload type hidden: each value's key check, and a way to seal it again. */
type Sealed = {
  name: string;
  each: (db: Db, visit: (id: number, check: KeyCheck, reseal: () => Promise<boolean>) => Promise<void> | void) => Promise<void>;
};

const erased = <P>(col: Column<P>): Sealed => ({
  name: col.name,
  each: async (db, visit) => {
    for (const id of await col.ids(db)) {
      const payload = await col.read(db, id);
      if (payload !== null) await visit(id, col.check(payload, id), () => col.reseal(db, id, payload));
    }
  },
});

/** Every sealed column (a new one is added here, or keys-status and reseal miss it). */
const COLUMNS: readonly Sealed[] = [erased(encryptedSecret), erased(webhookSecret), erased(mailAccountSecret), erased(mailCopySealed), erased(ideaFileData), erased(alertsWebhook), erased(offsiteSecret), erased(aiUserKey), erased(aiOrgKey), erased(aiRepoKey), erased(aiDataPassword)];

export type ColumnKeys = { column: string; total: number; unreadable: number } & Record<KeyName, number>;

export type KeysStatus = { sealingKey: KeyName; columns: ColumnKeys[]; warnings: string[] };

/** Per sealed column, how many values each key opens and how many none does; with what to fix first. */
export async function keysStatus(db: Db): Promise<KeysStatus> {
  const columns: ColumnKeys[] = [];
  for (const col of COLUMNS) {
    const c: ColumnKeys = { column: col.name, total: 0, unreadable: 0, CREDENTIALS_KEY: 0, CREDENTIALS_KEY_OLD: 0, SESSION_SECRET: 0 };
    await col.each(db, (_id, check) => {
      c.total++;
      if (check) c[check.key]++;
      else c.unreadable++;
    });
    columns.push(c);
  }
  const sum = (k: keyof Omit<ColumnKeys, "column">) => columns.reduce((n, c) => n + c[k], 0);
  const sealingKey = sealingKeyName();
  const warnings: string[] = [];
  if (sealingKey === "SESSION_SECRET") {
    warnings.push(
      "CREDENTIALS_KEY is not set: every sealed value and every share link depends on SESSION_SECRET. Set CREDENTIALS_KEY, restart, run reseal --apply, and only then change SESSION_SECRET.",
    );
  } else if (sum("SESSION_SECRET") > 0) {
    warnings.push(`${sum("SESSION_SECRET")} value(s) still open only with the key derived from SESSION_SECRET: run reseal --apply before changing SESSION_SECRET.`);
  }
  if (sum("CREDENTIALS_KEY_OLD") > 0) warnings.push(`${sum("CREDENTIALS_KEY_OLD")} value(s) still need CREDENTIALS_KEY_OLD: run reseal --apply before removing it.`);
  if (sum("unreadable") > 0) warnings.push(`${sum("unreadable")} value(s) open with no configured key: reseal lists them; they need the key they were sealed with, or a reconnect.`);
  return { sealingKey, columns, warnings };
}

export type ColumnReseal = { column: string; current: number; resealed: number; changed: number; unreadable: number[] };

export type ResealReport = { applied: boolean; sealingKey: KeyName; columns: ColumnReseal[] };

/**
 * Every value that opens but isn't sealed with the current key yet is sealed
 * again with it (counted only, unless `apply`); values no key opens are listed
 * by row id, left as they are. `changed`: rows written meanwhile by the server, skipped.
 */
export async function resealAll(db: Db, { apply }: { apply: boolean }): Promise<ResealReport> {
  const columns: ColumnReseal[] = [];
  for (const col of COLUMNS) {
    const c: ColumnReseal = { column: col.name, current: 0, resealed: 0, changed: 0, unreadable: [] };
    await col.each(db, async (id, check, reseal) => {
      if (!check) c.unreadable.push(id);
      else if (check.fresh) c.current++;
      else if (!apply) c.resealed++;
      else if (await reseal()) c.resealed++;
      else c.changed++;
    });
    columns.push(c);
  }
  return { applied: apply, sealingKey: sealingKeyName(), columns };
}
