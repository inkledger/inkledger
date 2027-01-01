import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { env } from "./lib/env";
import { getServerSetting, updateServerSetting } from "./lib/serverSettings";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { agentKeys, decisions, invites, mailAddinKeys, rememberedDevices, scimTokens, sessions, settings, users } from "@db/schema";
import { resetServerHostsCache } from "./lib/serverHosts";
import { getDb, migrateDb, migrationsFolder, q } from "./queries/connection";
import { baselineWhen, readMigrations, type MigrationFile } from "./queries/migrationCompat";
import { enterMaintenance, leaveMaintenance } from "./lib/maintenance";
import { lastAuditHash, recordRestoreFile, recordSystem } from "./lib/audit";
import { t } from "@contracts/i18n";
import { backupFailed, backupSucceeded } from "./ops/alerts";
import { privateFile, runTool } from "./lib/runTool";
import { END_ACCESS } from "../scripts/lib/end-access.mjs";
import { ACCOUNTS_IN_DUMP, ACCOUNTS_NOW, accountName, accountsAfter, accountsIn, afterSql, type AccountsAfter, type HeldAccount } from "../scripts/lib/restore-accounts.mjs";

/**
 * Database backups (pg_dump, custom format) into a folder outside the
 * container (docker-compose mounts ~/Backups/inkledger on /backups).
 * Scheduled from Settings → Backup; the newest N are kept.
 */
export const backupSettingsSchema = z.object({
  schedule: z.enum(["off", "hourly", "daily", "weekly"]),
  /** "HH:MM", local time (daily / weekly) */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** 1 = Monday … 7 = Sunday (weekly) */
  weekday: z.number().int().min(1).max(7),
  keep: z.number().int().min(1).max(365),
});
export type BackupSettings = z.infer<typeof backupSettingsSchema>;
export const DEFAULT_BACKUP: BackupSettings = { schedule: "daily", time: "02:00", weekday: 1, keep: 14 };

export type BackupState = { lastOkAt: number | null; lastError: string | null; lastErrorAt: number | null };
const SETTINGS_KEY = "backup";
const STATE_KEY = "backup.state";

/** A backup's name without its extension, "inkledger-20261016-000000", its date captured (year, month, day). */
export const BACKUP_STEM = String.raw`inkledger-(\d{4})(\d{2})(\d{2})-\d{6}`;
export const BACKUP_FILE = new RegExp(`^${BACKUP_STEM}\\.dump$`);

export function backupDir(): string {
  return process.env.BACKUP_DIR ?? (env.isProduction ? "/backups" : path.join(process.cwd(), "data/backups"));
}

/**
 * "inkledger-20261016-000000.dump", in UTC: names sort in time order (pruning, the newest
 * for drills, off-site thinning), which local time breaks in the hour the clocks go back.
 * Settings shows each backup's time in the user's own zone.
 */
export function backupName(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `inkledger-${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}.dump`;
}

/** Next scheduled run strictly after `now`, or null when off. */
export function nextRun(s: BackupSettings, now: Date): Date | null {
  if (s.schedule === "off") return null;
  if (s.schedule === "hourly") {
    const d = new Date(now);
    d.setMinutes(0, 0, 0);
    d.setHours(d.getHours() + 1);
    return d;
  }
  const [h, m] = s.time.split(":").map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (s.schedule === "daily") {
    if (d <= now) d.setDate(d.getDate() + 1);
    return d;
  }
  // weekly: JS getDay() is 0 = Sunday
  const want = s.weekday % 7;
  let add = (want - d.getDay() + 7) % 7;
  if (add === 0 && d <= now) add = 7;
  d.setDate(d.getDate() + add);
  return d;
}

/**
 * Which files go: all but the newest `keep` (names sort by time). The backup
 * being restored never goes, even when it is the oldest one.
 */
export function toPrune(files: string[], keep: number, spare: string | null = null): string[] {
  const ours = files.filter((f) => BACKUP_FILE.test(f)).sort();
  return ours.slice(0, Math.max(0, ours.length - keep)).filter((f) => f !== spare);
}

/** The backup a restore is reading right now (spared by pruning). */
let restoring: string | null = null;

/** A restore is replacing the database now (off-site copies and drills wait). */
export const isRestoring = () => restoring !== null;

export async function getBackupSettings(): Promise<BackupSettings> {
  const saved = backupSettingsSchema.partial().safeParse(await getServerSetting<unknown>(SETTINGS_KEY, {}));
  return { ...DEFAULT_BACKUP, ...(saved.success ? saved.data : {}) };
}

export async function setBackupSettings(patch: Partial<BackupSettings>): Promise<BackupSettings> {
  // In one step: a run recording its outcome and a change in Settings at once keep both.
  const next = await updateServerSetting<unknown>(SETTINGS_KEY, {}, (stored) => {
    const saved = backupSettingsSchema.partial().safeParse(stored);
    return backupSettingsSchema.parse({ ...DEFAULT_BACKUP, ...(saved.success ? saved.data : {}), ...patch });
  });
  reschedule();
  return next as BackupSettings;
}

const NO_STATE: BackupState = { lastOkAt: null, lastError: null, lastErrorAt: null };

export async function getBackupState(): Promise<BackupState> {
  return getServerSetting<BackupState>(STATE_KEY, NO_STATE);
}

/** The outcome merged into the state in one step: a drill or another run recording at once keeps its part. */
async function recordState(patch: Partial<BackupState>): Promise<void> {
  await updateServerSetting<BackupState>(STATE_KEY, NO_STATE, (s) => ({ ...s, ...patch }));
}

export function listBackups(dir = backupDir()): { name: string; size: number; at: number }[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => BACKUP_FILE.test(f))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, size: st.size, at: st.mtimeMs };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

/** The folder exists and we can write there (a disk may be unplugged). */
export function backupDirWritable(dir = backupDir()): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The database URL without its password, which goes in PGPASSWORD instead:
 * on the command line anyone running `ps` in the container would read it.
 */
export function pgTarget(): { url: string; env: NodeJS.ProcessEnv } {
  try {
    const u = new URL(env.databaseUrl);
    if (!u.password) return { url: env.databaseUrl, env: process.env };
    const password = decodeURIComponent(u.password);
    u.password = "";
    return { url: u.toString(), env: { ...process.env, PGPASSWORD: password } };
  } catch {
    return { url: env.databaseUrl, env: process.env };
  }
}

/**
 * The database emptied, then the dump, in one transaction: the database is the backup's.
 * (pg_restore --clean drops only what the backup holds: a table added since, with a key
 * on one of its tables, made it fail.) The dump comes as SQL from pg_restore and goes
 * into psql; if pg_restore fails halfway, psql is stopped before its input ends, so
 * nothing is committed. Notices are left out: a failure's message starts with its cause.
 */
const EMPTY_DATABASE = "SET client_min_messages = warning;\nDROP SCHEMA IF EXISTS drizzle CASCADE;\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n";

/** A request about a backup that can't be (no such name, no such file, nobody said who stays off), as opposed to one that failed. */
export class BackupError extends Error {
  readonly kind: "invalid" | "notFound" | "busy" | "accounts";
  constructor(kind: BackupError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

/**
 * The last statement of a restore, on one line: refuses a backup this build can't start on, as a
 * start on it would (migrationGuard.ts). Migrations from 0.3.1 on that this build doesn't know (a
 * newer version's, or a canary's that never shipped) only when the registry calls them compatible;
 * a dump from before the registry may have none. From 0.3.1 on, none of this build's migrations
 * older than the backup's newest may be missing (drizzle would never apply it), and each must be
 * this build's file (same hash as drizzle stored).
 */
export function newerBackupRefused(migrations: readonly MigrationFile[]): string {
  const newest = migrations.at(-1)?.when ?? 0;
  const baseline = Math.min(baselineWhen(migrations), newest);
  // Hashes are hex and whens numbers: nothing here needs quoting beyond the literal quotes.
  const whens = migrations.length ? migrations.map((m) => m.when + "::bigint").join(", ") : "0::bigint";
  const ours = migrations.filter((m) => m.when > baseline).map((m) => "(" + m.when + "::bigint, '" + m.hash + "')");
  const foreign = "m.created_at > " + baseline + " AND m.created_at NOT IN (" + whens + ")";
  const changed = ours.length
    ? "SELECT count(*) INTO changed FROM drizzle.__drizzle_migrations m JOIN (VALUES " + ours.join(", ") + ") AS f(created_at, hash) ON f.created_at = m.created_at WHERE f.hash <> m.hash; "
    : "";
  return (
    "DO $$ DECLARE ahead bigint; changed bigint := 0; skipped bigint; BEGIN " +
    "IF to_regclass('public.migration_compat') IS NULL THEN SELECT count(*) INTO ahead FROM drizzle.__drizzle_migrations m WHERE " + foreign + "; " +
    "ELSE SELECT count(*) INTO ahead FROM drizzle.__drizzle_migrations m WHERE " + foreign + " AND NOT EXISTS " +
    "(SELECT 1 FROM public.migration_compat c WHERE c.created_at = m.created_at AND c.hash = m.hash AND c.compatible); END IF; " +
    changed +
    "SELECT count(*) INTO skipped FROM unnest(ARRAY[" + ours.map((o) => o.slice(1, o.indexOf(","))).concat(["0::bigint"]).join(", ") + "]) AS f(created_at) WHERE f.created_at > 0 AND f.created_at <= (SELECT coalesce(max(created_at), 0) FROM drizzle.__drizzle_migrations) " +
    "AND NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations m WHERE m.created_at = f.created_at); " +
    "IF ahead > 0 THEN RAISE EXCEPTION 'This backup comes from a newer inkledger: restore it there, or one taken with this version.'; END IF; " +
    "IF changed > 0 THEN RAISE EXCEPTION 'This backup''s migrations differ from this version''s: restore it on the version that took it.'; END IF; " +
    "IF skipped > 0 THEN RAISE EXCEPTION 'This backup lacks migrations older than its newest one: restore it on the version that took it.'; END IF; END $$;\n"
  );
}

/** `after`: who is on once it is in, done in the same transaction (restore-accounts.mjs); none for a safety copy put back. */
export function restoreInto(target: { url: string; env: NodeJS.ProcessEnv }, file: string, after: AccountsAfter | null = null): Promise<void> {
  return new Promise((resolve, reject) => {
    const restoreBin = process.env.PG_RESTORE_BIN ?? "pg_restore";
    const psqlBin = process.env.PSQL_BIN ?? "psql";
    const dump = spawn(restoreBin, ["--no-owner", "--file=-", file], { stdio: ["ignore", "pipe", "pipe"], env: target.env });
    const psql = spawn(psqlBin, ["--no-psqlrc", "--quiet", "--single-transaction", "--set=ON_ERROR_STOP=1", `--dbname=${target.url}`], {
      stdio: ["pipe", "ignore", "pipe"],
      env: target.env,
    });
    let err = "";
    let failed = false;
    const fail = (e: Error) => {
      if (failed) return;
      failed = true;
      dump.kill();
      psql.kill();
      reject(e);
    };
    dump.stderr.on("data", (d) => (err += String(d)));
    psql.stderr.on("data", (d) => (err += String(d)));
    dump.on("error", fail);
    psql.on("error", fail);
    psql.stdin.on("error", () => undefined); // psql gone: its exit says why
    psql.stdin.write(EMPTY_DATABASE);
    dump.stdout.pipe(psql.stdin, { end: false });
    dump.on("close", (code) => {
      // Last, before the commit: a backup from a newer build (migrations this one doesn't
      // know) is refused, or the server would be left on a schema it can't start on.
      // In the same transaction too: the backup's sessions, devices, keys, tokens and links end.
      // (Schema-qualified: the dump's SQL empties the search path.)
      if (code === 0) psql.stdin.end(`${END_ACCESS}${after ? afterSql(after) : ""}${newerBackupRefused(readMigrations(migrationsFolder()))}`);
      else fail(new Error(err.trim() || t("server.backup.exitedWith", { bin: restoreBin, code: code ?? "?" })));
    });
    psql.on("close", (code) => {
      if (failed) return;
      if (code === 0) resolve();
      else fail(new Error(err.trim() || t("server.backup.exitedWith", { bin: psqlBin, code: code ?? "?" })));
    });
  });
}

let running: Promise<string> | null = null;

/** One backup now (never two at once); returns the file name. */
export function runBackup(): Promise<string> {
  running ??= (async () => {
    const dir = backupDir();
    const name = backupName(new Date());
    const tmp = path.join(dir, `.${name}.partial`);
    try {
      if (!backupDirWritable(dir)) throw new Error(t("server.backup.dirNotWritable", { dir }));
      const target = pgTarget();
      // Readable by this server's user only, from the first byte: a dump holds password hashes
      // and sealed credentials (pg_dump writes into the file made here, keeping its mode).
      privateFile(tmp);
      await runTool(process.env.PG_DUMP_BIN ?? "pg_dump", ["--format=custom", `--file=${tmp}`, target.url], { env: target.env });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, path.join(dir, name));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      const msg = e instanceof Error ? e.message : String(e);
      await recordState({ lastError: msg.slice(0, 500), lastErrorAt: Date.now() });
      await backupFailed();
      throw e;
    }
    // The dump is in place: what follows is housekeeping, and its failing never makes this a failed backup.
    try {
      const { keep } = await getBackupSettings();
      // Never the dump just made: a name from before the UTC names may sort after it for a few hours.
      for (const old of toPrune(fs.readdirSync(dir), keep, restoring)) if (old !== name) fs.rmSync(path.join(dir, old), { force: true });
    } catch (e) {
      console.warn(`[backup] old backups not pruned: ${String(e)}`);
    }
    try {
      await recordState({ lastOkAt: Date.now() });
      await backupSucceeded();
    } catch (e) {
      console.warn(`[backup] outcome not recorded: ${String(e)}`);
    }
    // Off-site after it, on its own: a slow upload never holds the next backup, and a
    // failed one never fails this. Not the safety copy a restore takes first.
    if (!restoring) void import("./backupOffsite").then((m) => m.queueOffsite(name)).catch((e: unknown) => console.warn(`[backup] off-site: ${String(e)}`));
    return name;
  })().finally(() => {
    running = null;
  });
  return running;
}

/** A backup's path, when there is such a file. */
function backupFile(name: string): string {
  if (!BACKUP_FILE.test(name)) throw new BackupError("invalid", t("server.backup.invalid"));
  const file = path.join(backupDir(), name);
  if (!fs.existsSync(file)) throw new BackupError("notFound", t("server.backup.notFound"));
  return file;
}

const heldIn = async (file: string) => accountsIn(await runTool(process.env.PG_RESTORE_BIN ?? "pg_restore", [...ACCOUNTS_IN_DUMP, file]));
/** What the backup's accounts would become now: the data of now says who was turned off, or erased, since. */
async function accountsAfterNow(held: readonly HeldAccount[], stayOff: readonly number[] | null): Promise<AccountsAfter> {
  const now = await q<{ account: HeldAccount }>(ACCOUNTS_NOW);
  return accountsAfter(held, now.map((r) => r.account), stayOff && ((a) => stayOff.includes(a.id)));
}

/** Names alone: what a page shows. */
const named = (list: readonly HeldAccount[]) => list.map(accountName);
const saidOf = (a: AccountsAfter) => ({ keptOff: named(a.off), oldPassword: named(a.oldPassword), ownerAgain: named(a.ownerAgain), providersOff: (a.providers ?? []).filter((p) => !p.on).map((p) => p.name) });
export type RestoredAccounts = ReturnType<typeof saidOf>;
/** What the audit keeps of them: ids (a name would outlive its account's erasure), and how many (a long list is cut there; the file copy has it whole). */
const counted = (list: readonly HeldAccount[]) => ({ count: list.length, ids: list.map((a) => a.id) });
const auditedOf = (a: AccountsAfter) => ({ keptOff: counted(a.off), ownerAgain: counted(a.ownerAgain) });

/**
 * Before a restore: who stays off after it, whose password is the old one again, who is an owner again.
 * `ask`: those this server's data can't say of (it isn't the backup's own, or is older than they are), so
 * whoever restores does; `owner`: an owner is on whatever they say.
 */
export async function restorePreview(name: string): Promise<RestoredAccounts & { ask: { id: number; name: string; owner: boolean }[] | null; owner: boolean }> {
  const after = await accountsAfterNow(await heldIn(backupFile(name)), null);
  return { ...saidOf(after), ask: after.ask.length ? after.ask.map((a) => ({ id: a.id, name: accountName(a), owner: a.owner })) : null, owner: after.on.some((a) => a.owner && !after.ask.includes(a) && !after.off.includes(a)) };
}

/**
 * Replace the database with a backup. A safety backup of the current data
 * comes first, so a wrong pick can be undone.
 */
export async function restoreBackup(
  name: string,
  /**
   * Whoever restores stays signed in, and their device remembered (when their account,
   * same id and name, is in the backup and on).
   */
  opts: { keepSession?: Keep; by?: { userId: number; label: string }; stayOff?: readonly number[] } = {},
): Promise<{ safety: string; preRestoreLastHash: string; accounts: RestoredAccounts; audited: ReturnType<typeof auditedOf> }> {
  const file = backupFile(name);
  // One at a time: a second one's end would reopen the server while the first still replaces the data.
  if (restoring) throw new BackupError("busy", t("server.backup.busy"));
  restoring = name;
  try {
    const held = await heldIn(file);
    /** Who will be on, or why it can't go: nobody said who was turned off since, or no owner would be on. */
    const decided = async () => {
      const after = await accountsAfterNow(held, opts.stayOff ?? null);
      if (after.refused) throw new BackupError("accounts", after.refused === "who" ? t("server.backup.sayWhoStaysOff", { name }) : t("server.backup.noOwnerOn", { names: named(after.on.filter((a) => a.owner)).join(", ") }));
      return after;
    };
    await decided();
    // The restorer's remembered device as it is now (the backup's goes with everyone's).
    const device = opts.keepSession?.deviceId
      ? (
          await getDb()
            .select({ expiresAt: rememberedDevices.expiresAt, lastUsedAt: rememberedDevices.lastUsedAt, createdAt: rememberedDevices.createdAt })
            .from(rememberedDevices)
            .where(
              and(
                eq(rememberedDevices.id, opts.keepSession.deviceId),
                eq(rememberedDevices.userId, opts.keepSession.userId),
                gt(rememberedDevices.expiresAt, new Date()),
              ),
            )
        )[0]
      : undefined;
    // Nothing writes while the database is replaced: syncs under way finish first, new ones wait.
    enterMaintenance("restore");
    let closed = false;
    try {
      const { settleInFlightSyncs } = await import("./sync/orchestrator");
      await settleInFlightSyncs(30_000);
      // A backup already under way began before writes stopped: it ends first, then a fresh one is taken.
      while (running) await running.catch(() => undefined);
      const safety = await runBackup();
      // The log as it stood: the file keeps it, whatever the backup's log says after.
      const preRestoreLastHash = await lastAuditHash();
      // Asked again now that nothing writes: someone may have been turned off a moment ago.
      const after = await decided();
      const accounts = saidOf(after);
      const said = { name, actorUserId: opts.by?.userId ?? null, actorLabel: opts.by?.label ?? "", lastHash: preRestoreLastHash, safety, keptOff: after.off.map((a) => a.id) };
      recordRestoreFile("before", said);
      // The newest share-link generation now: a link revoked since the backup stays revoked.
      const [{ shares }] = await getDb().select({ shares: sql<number>`coalesce(max(${settings.shareLinkGeneration}), 0)`.mapWith(Number) }).from(settings);
      let replaced = false;
      try {
        await restoreInto(pgTarget(), file, after);
        replaced = true;
        // A backup from an older version lacks the newest columns: bring it up to date.
        await migrateDb();
        // On the schema of now: whoever restored signs in on.
        await signOutAfterRestore(opts.keepSession, device, shares);
      } catch (e) {
        const cause = e instanceof Error ? e.message : String(e);
        recordRestoreFile("after", { ...said, outcome: "failed", error: cause.slice(0, 500), lastHash: await lastAuditHash().catch(() => "") });
        // Not replaced (the transaction never committed): the data is as it was.
        if (!replaced) throw new Error(`${cause} (${safety})`, { cause: e });
        // Replaced, then it failed: the safety copy taken first goes back in.
        try {
          await restoreInto(pgTarget(), path.join(backupDir(), safety));
          await migrateDb();
        } catch (e2) {
          // Neither: the server stays closed to writes until someone restores by hand.
          closed = true;
          throw new Error(t("server.backup.stuck", { cause, safety, again: e2 instanceof Error ? e2.message : String(e2) }), { cause: e2 });
        }
        throw new Error(t("server.backup.broughtBack", { cause, safety }), { cause: e });
      } finally {
        // What was read of the replaced data (allowed hosts, access) is read again.
        if (replaced) resetServerHostsCache();
      }
      recordRestoreFile("after", { ...said, lastHash: await lastAuditHash() });
      return { safety, preRestoreLastHash, accounts, audited: auditedOf(after) };
    } finally {
      if (!closed) leaveMaintenance();
    }
  } finally {
    restoring = null;
  }
}

/**
 * The sessions, remembered devices, keys, SCIM tokens and unused invite links the backup held would let in again
 * whoever was signed out since (a reset, an account turned off, a key revoked): everyone signs in again
 * (makes a new key for Outlook, links their agent again; an owner makes new SCIM tokens, whoever invited someone sends a new link), but whoever restored (only as themselves: an id may be someone else's in the backup).
 */
type Keep = { id: string; userId: number; username: string; deviceId?: string };

async function signOutAfterRestore(keep?: Keep, device?: { expiresAt: Date; lastUsedAt: Date; createdAt: Date }, shares = 0) {
  const db = getDb();
  await db.delete(rememberedDevices);
  await db.delete(sessions);
  await db.delete(mailAddinKeys);
  await db.delete(invites).where(isNull(invites.usedAt));
  await db.update(agentKeys).set({ revokedAt: new Date() }).where(isNull(agentKeys.revokedAt));
  await db.update(scimTokens).set({ revokedAt: new Date() }).where(isNull(scimTokens.revokedAt));
  // Share links signed before (revoked since the backup or not) stop: above any generation used,
  // for every account (one whose settings came after the backup too).
  await db.execute(
    sql`INSERT INTO settings (user_id, share_link_generation) SELECT id, ${shares} + 1 FROM users
      ON CONFLICT (user_id) DO UPDATE SET share_link_generation = greatest(settings.share_link_generation, ${shares}) + 1`,
  );
  // Questions open then are not questions now: the restored data says what is to log.
  await db.delete(decisions);
  if (!keep) return;
  const [still] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, keep.userId), eq(users.username, keep.username), isNull(users.disabledAt)));
  if (!still) return;
  await db.insert(sessions).values({ id: keep.id, userId: keep.userId, expiresAt: new Date(Date.now() + env.sessionDays * 86_400_000) });
  if (keep.deviceId && device) await db.insert(rememberedDevices).values({ id: keep.deviceId, userId: keep.userId, ...device });
}

let timer: ReturnType<typeof setTimeout> | undefined;
let enabled = false;
/** Bumped by every reschedule: only the latest one's settings arm the timer (two saves in a row arm one backup, not two). */
let generation = 0;

/** The settings couldn't be read (the database away): the schedule tries again this much later, it never stops. */
export const RESCHEDULE_RETRY_MS = 5 * 60_000;

/** (Re)arms the next scheduled backup from the saved settings. */
export function reschedule() {
  if (!enabled) return;
  clearTimeout(timer);
  const mine = ++generation;
  const arm = (ms: number, then: () => void) => {
    if (!enabled || mine !== generation) return;
    clearTimeout(timer);
    timer = setTimeout(then, ms);
    timer.unref();
  };
  getBackupSettings()
    .then((s) => {
      const at = nextRun(s, new Date());
      if (!at) return;
      // setTimeout caps at ~24.8 days; weekly fits.
      arm(at.getTime() - Date.now(), () => {
        void runBackup()
          .then((name) => recordSystem({ kind: "system", label: "schedule" }, "backup.run", { target: { type: "backup", id: name }, after: { name, scheduled: true } }))
          .catch((e: unknown) => console.warn(`[backup] ${String(e)}`))
          .finally(reschedule);
      });
    })
    .catch((e: unknown) => {
      console.warn(`[backup] schedule not read, trying again in ${RESCHEDULE_RETRY_MS / 60_000} min: ${String(e)}`);
      arm(RESCHEDULE_RETRY_MS, reschedule);
    });
}

/** This process runs the backup schedule (the container), for /api/ready. */
export const backupSchedulerOn = () => enabled;

/** The container runs the schedule (the dev server shares the database: never twice). */
export function startBackupScheduler() {
  enabled = true;
  reschedule();
  return () => {
    enabled = false;
    clearTimeout(timer);
  };
}
