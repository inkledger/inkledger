import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-backups-"));
// Fake pg_dump / pg_restore: write the --file / record the call (the real
// ones run in the container, against Postgres).
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-bin-"));
// FAKE_DUMP_GATE: waits until that file exists (a dump still running). Each call is logged in dumps.log.
fs.writeFileSync(
  path.join(BIN, "pg_dump"),
  `#!/bin/sh\necho call >> "${DIR}/dumps.log"\nif [ -n "$FAKE_DUMP_GATE" ]; then while [ ! -f "$FAKE_DUMP_GATE" ]; do sleep 0.02; done; fi\nfor a in "$@"; do case "$a" in --file=*) echo dump > "\${a#--file=}";; esac; done\n`,
  { mode: 0o755 },
);
// Asked for the accounts (--table=users) it gives those in users.copy, none without it (dumpHolds).
// Like the real one: a missing file fails. Also records the password env, and
// writes the dump as SQL on stdout (FAKE_RESTORE_FAIL: dies halfway through, once
// psql is up, so the test sees psql stopped rather than never started).
fs.writeFileSync(
  path.join(BIN, "pg_restore"),
  `#!/bin/sh\nfor a in "$@"; do f="$a"; done\ncase "$*" in *--table=users*) echo "COPY public.users (id, username, role, password_hash, disabled_at, created_at) FROM stdin;"; cat "${DIR}/users.copy" 2>/dev/null; echo '\\.'; exit 0;; esac\n[ -f "$f" ] || { echo "no file $f" >&2; exit 1; }\necho "$@ pw=$PGPASSWORD" > "${DIR}/restored.txt"\necho "-- the dump's SQL"\n[ -n "$FAKE_RESTORE_SLOW" ] && sleep 0.6\n[ -n "$FAKE_RESTORE_FAIL" ] && { i=0; while [ ! -s "${DIR}/psql.pid" ] && [ $i -lt 100 ]; do sleep 0.02; i=$((i+1)); done; echo "broken archive" >&2; exit 1; }\necho "-- end of dump"\n`,
  { mode: 0o755 },
);
// psql: records its pid, its arguments and what it was fed; "committed" only once its input ended.
fs.writeFileSync(
  path.join(BIN, "psql"),
  `#!/bin/sh\necho $$ > "${DIR}/psql.pid"\necho "$@ pw=$PGPASSWORD" > "${DIR}/psql-args.txt"\ncat > "${DIR}/psql-input.sql"\necho committed >> "${DIR}/psql-input.sql"\n`,
  { mode: 0o755 },
);
process.env.DATABASE_URL = ":memory:";
process.env.BACKUP_DIR = DIR;
process.env.PG_DUMP_BIN = path.join(BIN, "pg_dump");
process.env.PG_RESTORE_BIN = path.join(BIN, "pg_restore");
process.env.PSQL_BIN = path.join(BIN, "psql");
const AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-audit-"));
process.env.AUDIT_DIR = AUDIT_DIR;

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);

/** Migrations failing after a restore, as many times as asked (a backup the schema of now can't take). */
const migrate = vi.hoisted(() => ({ failures: 0, restored: null as null | (() => Promise<unknown>) }));
vi.mock("./queries/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("./queries/connection")>();
  return {
    ...real,
    migrateDb: async () => {
      if (migrate.failures > 0) {
        migrate.failures--;
        throw new Error("migration failed");
      }
      // What the restored dump held (the fake psql writes nothing): set by a test, once.
      const restored = migrate.restored;
      migrate.restored = null;
      await restored?.();
      return real.migrateDb();
    },
  };
});

/** The accounts the next dumps hold: [id, username, role, password hash, off at, made at], as COPY writes them. */
const dumpHolds = (...rows: [number, string, "admin" | "member", string | null, number | null, number][]) => fs.writeFileSync(path.join(DIR, "users.copy"), rows.map((r) => r.map((c) => c ?? "\\N").join("\t") + "\n").join(""));

/** How many times a restore finished waiting for the syncs under way (it takes its safety backup next). */
const syncs = vi.hoisted(() => ({ settled: 0 }));
vi.mock("./sync/orchestrator", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sync/orchestrator")>();
  return {
    ...real,
    settleInFlightSyncs: async (...args: Parameters<typeof real.settleInFlightSyncs>) => {
      const out = await real.settleInFlightSyncs(...args);
      syncs.settled++;
      return out;
    },
  };
});

// The wall clock held, moved a second on by the test: a dump's name has seconds, and the safety
// backup a restore takes first must not get the name of one just made.
beforeAll(() => void vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }));
afterAll(() => void vi.useRealTimers());
const nextSecond = () => vi.setSystemTime(Date.now() + 1000);

describe("backup schedule", () => {
  it("computes the next run", async () => {
    const { nextRun, DEFAULT_BACKUP: base } = await import("./backup");
    const now = at(2026, 10, 16, 17, 30); // a Friday
    expect(nextRun({ ...base, schedule: "off" }, now)).toBeNull();
    expect(nextRun({ ...base, schedule: "hourly" }, now)).toEqual(at(2026, 10, 16, 18));
    expect(nextRun({ ...base, schedule: "daily", time: "18:00" }, now)).toEqual(at(2026, 10, 16, 18));
    expect(nextRun({ ...base, schedule: "daily", time: "02:00" }, now)).toEqual(at(2026, 10, 17, 2));
    expect(nextRun({ ...base, schedule: "weekly", time: "02:00", weekday: 1 }, now)).toEqual(at(2026, 10, 19, 2));
    expect(nextRun({ ...base, schedule: "weekly", time: "18:00", weekday: 5 }, now)).toEqual(at(2026, 10, 16, 18));
    expect(nextRun({ ...base, schedule: "weekly", time: "09:00", weekday: 5 }, now)).toEqual(at(2026, 10, 23, 9));
    expect(nextRun({ ...base, schedule: "weekly", time: "09:00", weekday: 7 }, now)).toEqual(at(2026, 10, 18, 9));
  });

  it("names files by UTC time and keeps the newest N", async () => {
    const { backupName, toPrune } = await import("./backup");
    expect(backupName(new Date(Date.UTC(2026, 0, 2, 3, 4)))).toBe("inkledger-20260102-030400.dump");
    const files = ["inkledger-20260101-020000.dump", "inkledger-20260103-020000.dump", "inkledger-20260102-020000.dump", "notes.txt"];
    expect(toPrune(files, 2)).toEqual(["inkledger-20260101-020000.dump"]);
    expect(toPrune(files, 5)).toEqual([]);
    expect(toPrune(files, 2, "inkledger-20260101-020000.dump")).toEqual([]);
  });

  it("a backup taken in the hour the clocks go back sorts after the one before it", async () => {
    const { backupName } = await import("./backup");
    // Europe/Rome, 25 Oct 2026: 02:50 summer time, then 02:10 winter time twenty minutes later.
    const earlier = backupName(new Date("2026-10-25T00:50:00Z"));
    const later = backupName(new Date("2026-10-25T01:10:00Z"));
    expect([later, earlier].sort()).toEqual([earlier, later]);
  });
});

describe("backups on disk", () => {
  beforeAll(async () => {
    const conn = await import("./queries/connection");
    await conn.resetDbForTests();
  });

  it("«Backup ora» writes a dump, prunes beyond `keep`, records the outcome", async () => {
    const b = await import("./backup");
    await b.setBackupSettings({ keep: 2 });
    for (const old of ["inkledger-20200101-000000.dump", "inkledger-20200102-000000.dump"]) fs.writeFileSync(path.join(DIR, old), "x");
    const name = await b.runBackup();
    expect(fs.readFileSync(path.join(DIR, name), "utf8").trim()).toBe("dump");
    expect(b.listBackups().map((f) => f.name)).toEqual([name, "inkledger-20200102-000000.dump"]);
    expect((await b.getBackupState()).lastOkAt).toBeTypeOf("number");
    // No half-written file is ever listed.
    expect(fs.readdirSync(DIR).some((f) => f.endsWith(".partial"))).toBe(false);
  });

  it("a dump is readable by this server's user only (it holds password hashes and sealed credentials)", async () => {
    const b = await import("./backup");
    const previous = process.umask(0o022);
    // One file more, pruning none (the next test restores the oldest).
    await b.setBackupSettings({ keep: 10 });
    try {
      const name = await b.runBackup();
      expect(fs.statSync(path.join(DIR, name)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
      fs.rmSync(path.join(DIR, b.listBackups()[0].name));
      await b.setBackupSettings({ keep: 2 });
    }
  });

  it("a restore leaves its records in the audit file, and its event names the log before it", async () => {
    const { appRouter } = await import("./router");
    const { getDb } = await import("./queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const { recordSystem, flushAudit } = await import("./lib/audit");
    const { q } = await import("./queries/connection");
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('auditor-restore', 'A', 'admin', 1) RETURNING id");
    const [admin] = await getDb().select().from(users).where(eq(users.id, id));
    const last = await recordSystem({ kind: "system", label: "test" }, "backup.run", { after: { name: "before-restore" } });
    await flushAudit();
    nextSecond(); // a new second → a new safety file name
    const caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: admin, sessionId: null, deviceId: "dev-restore" });
    await caller.backup.restore({ name: "inkledger-20200102-000000.dump" });
    // The file, whatever the database says now: before and after, with the log's last hash before it.
    const lines = fs
      .readdirSync(AUDIT_DIR)
      .flatMap((f) => fs.readFileSync(path.join(AUDIT_DIR, f), "utf8").trim().split("\n"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.action === "backup.restore");
    expect(lines.map((l) => [l.phase, l.outcome, l.actorUserId, l.name])).toEqual([
      ["before", "ok", id, "inkledger-20200102-000000.dump"],
      ["after", "ok", id, "inkledger-20200102-000000.dump"],
    ]);
    expect(lines[0].lastHash).toBe(last!.hash);
    // In the database: one restore.completed event, pointing at the log as it was.
    const [done] = await q<{ action: string; after: string }>("SELECT action, after FROM audit_events WHERE action LIKE '%restore%' ORDER BY id DESC LIMIT 1");
    expect(done.action).toBe("restore.completed");
    expect(JSON.parse(done.after)).toMatchObject({ name: "inkledger-20200102-000000.dump", preRestoreLastHash: last!.hash, keptOff: { count: expect.any(Number) as unknown } });
    expect(done.after).not.toContain("[redacted]");
  }, 60_000);

  it("restoring makes a safety backup first, and refuses unknown files", async () => {
    const b = await import("./backup");
    const [newest] = b.listBackups();
    nextSecond(); // a new second → a new file name
    const { safety } = await b.restoreBackup("inkledger-20200102-000000.dump");
    expect(safety).not.toBe(newest.name);
    // The dump goes in whole, in one transaction, over an emptied database: a backup from
    // before a migration that added a table must not trip over that table (it can't be
    // dropped by --clean, which only knows what the backup holds).
    const restored = fs.readFileSync(path.join(DIR, "restored.txt"), "utf8");
    expect(restored).toMatch(/--file=- .*inkledger-20200102-000000\.dump/);
    expect(restored).not.toContain("--clean");
    const psqlArgs = fs.readFileSync(path.join(DIR, "psql-args.txt"), "utf8");
    expect(psqlArgs).toContain("--single-transaction");
    expect(psqlArgs).toContain("ON_ERROR_STOP=1");
    const fed = fs.readFileSync(path.join(DIR, "psql-input.sql"), "utf8");
    // Quiet: a failure's message starts with its cause, not one "drop cascades to" notice per table.
    expect(fed.startsWith("SET client_min_messages = warning;")).toBe(true);
    expect(fed.indexOf("DROP SCHEMA public CASCADE")).toBeGreaterThanOrEqual(0);
    expect(fed.indexOf("DROP SCHEMA public CASCADE")).toBeLessThan(fed.indexOf("-- the dump's SQL"));
    // Before it commits: a backup from a newer build (migrations this one doesn't know) is refused.
    // In the same transaction: no session the backup held is ever valid.
    expect(fed).toMatch(/-- end of dump\nDO \$\$ [^\n]*DELETE FROM public\.remembered_devices;[^\n]*\nDO \$\$ [^\n]*DELETE FROM public\.sessions;[^\n]*\nDO \$\$ [^\n]*DELETE FROM public\.mail_addin_keys;[^\n]*\nDO \$\$ [^\n]*DELETE FROM public\.invites WHERE used_at IS NULL;[^\n]*\nDO \$\$ [^\n]*to_regclass\('public\.agent_keys'\) IS NOT NULL THEN UPDATE public\.agent_keys SET revoked_at[^\n]*\nDO \$\$ [^\n]*to_regclass\('public\.scim_tokens'\) IS NOT NULL THEN UPDATE public\.scim_tokens SET revoked_at[^\n]*\nDO \$\$ [^\n]*share_link_generation[^\n]*\nDO \$\$ [^\n]*SET jit_enabled = 0;[^\n]*\nDO \$\$ [^\n]*newer inkledger[^\n]*\ncommitted/);
    // The oldest of `keep` files: the safety backup must not prune it away.
    expect(fs.existsSync(path.join(DIR, "inkledger-20200102-000000.dump"))).toBe(true);
    await expect(b.restoreBackup("../etc/passwd")).rejects.toThrow(/Invalid backup/);
  });

  it("a restore's safety backup is a dump taken once writes stopped, not one already running", async () => {
    const b = await import("./backup");
    const m = await import("./lib/maintenance");
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    const gate = path.join(DIR, "dump.gate");
    const log = path.join(DIR, "dumps.log");
    fs.rmSync(gate, { force: true });
    fs.rmSync(log, { force: true });
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0);
    nextSecond();
    process.env.FAKE_DUMP_GATE = gate;
    try {
      const scheduled = b.runBackup();
      await expect.poll(calls).toBe(1);
      const settled = syncs.settled;
      const restoring = b.restoreBackup("inkledger-20200102-000000.dump");
      await expect.poll(() => m.inMaintenance()).toBe(true);
      // The restore is about to take its safety backup while the first dump still runs.
      await expect.poll(() => syncs.settled).toBe(settled + 1);
      nextSecond();
      fs.writeFileSync(gate, "go");
      const first = await scheduled;
      const { safety } = await restoring;
      expect(calls()).toBe(2);
      expect(safety).not.toBe(first);
    } finally {
      delete process.env.FAKE_DUMP_GATE;
      fs.rmSync(gate, { force: true });
    }
  });

  it("while a restore runs the server is in maintenance: writes wait, syncs don't start", async () => {
    const b = await import("./backup");
    const m = await import("./lib/maintenance");
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    nextSecond();
    process.env.FAKE_RESTORE_SLOW = "1";
    try {
      const restoring = b.restoreBackup("inkledger-20200102-000000.dump");
      await expect.poll(() => m.inMaintenance(), { timeout: 10_000 }).toBe(true);
      const { syncUser } = await import("./sync/orchestrator");
      await expect(syncUser({ id: 1 } as Parameters<typeof syncUser>[0])).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      // One restore at a time: a second one is refused, and doesn't end the first's maintenance.
      await expect(b.restoreBackup("inkledger-20200102-000000.dump")).rejects.toMatchObject({ kind: "busy" });
      expect(m.inMaintenance()).toBe(true);
      await restoring;
    } finally {
      delete process.env.FAKE_RESTORE_SLOW;
    }
    expect(m.inMaintenance()).toBe(false);
  });

  it("a failure after the backup went in brings the safety copy back; if that fails too, the server stays closed", async () => {
    const b = await import("./backup");
    const m = await import("./lib/maintenance");
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    nextSecond();
    migrate.failures = 1;
    const err = await b.restoreBackup("inkledger-20200102-000000.dump").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/brought back/);
    // The last thing restored is the safety copy taken first.
    const last = fs.readFileSync(path.join(DIR, "restored.txt"), "utf8");
    expect(last).toMatch(/inkledger-\d{8}-\d{6}\.dump/);
    expect(last).not.toContain("inkledger-20200102-000000.dump");
    expect(m.inMaintenance()).toBe(false);

    nextSecond();
    migrate.failures = 2;
    await expect(b.restoreBackup("inkledger-20200102-000000.dump")).rejects.toThrow(/stays closed/);
    expect(m.inMaintenance()).toBe(true);
    m.leaveMaintenance();
  });

  it("a dump that breaks halfway is never committed: psql is stopped before its input ends", async () => {
    const b = await import("./backup");
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    for (const f of ["psql-input.sql", "psql.pid"]) fs.rmSync(path.join(DIR, f), { force: true });
    process.env.FAKE_RESTORE_FAIL = "1";
    try {
      await expect(b.restoreBackup("inkledger-20200102-000000.dump")).rejects.toThrow(/broken archive/);
    } finally {
      delete process.env.FAKE_RESTORE_FAIL;
    }
    // Stopped, never left waiting on its input (a real one would hold the transaction and its locks).
    const alive = () => {
      if (!fs.existsSync(path.join(DIR, "psql.pid"))) return false; // stopped before it even began (the fake waits for it: see the next check)
      // Stopped while writing its pid: no pid (and 0 would ask about the whole process group).
      const pid = Number(fs.readFileSync(path.join(DIR, "psql.pid"), "utf8"));
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(fs.existsSync(path.join(DIR, "psql.pid")), "psql was up when the dump broke").toBe(true);
    await expect.poll(alive, { timeout: 10_000 }).toBe(false);
    const fed = fs.existsSync(path.join(DIR, "psql-input.sql")) ? fs.readFileSync(path.join(DIR, "psql-input.sql"), "utf8") : "";
    expect(fed).not.toContain("committed");
  });

  it("after a restore everyone is signed out but whoever restored (no session the backup held comes back)", async () => {
    const b = await import("./backup");
    const { q } = await import("./queries/connection");
    const [me] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('restorer', 'R', 'admin', 1) RETURNING id");
    const [other] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('other', 'O', 1) RETURNING id");
    const later = Date.now() + 86_400_000;
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('mine', ?, ?, 1), ('revoked-but-back', ?, ?, 1)", me.id, later, other.id, later);
    await q("INSERT INTO remembered_devices (id, user_id, expires_at, last_used_at, created_at) VALUES ('dev', ?, ?, 1, 1), ('my-dev', ?, ?, 7, 3), ('my-old-dev', ?, 5, 1, 1)", other.id, later, me.id, later, me.id);
    await q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (?, 'hash-other', 1), (?, 'hash-mine', 1)", other.id, me.id);
    await q("INSERT INTO agent_keys (user_id, key_hash, label, created_at, revoked_at) VALUES (?, 'agent-other', 'l', 1, NULL), (?, 'agent-mine', 'l', 1, NULL), (?, 'agent-old', 'l', 1, 5)", other.id, me.id, me.id);
    const [idp] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, created_at) VALUES ('oidc', 'Corp', 'https://idp.example', 1) RETURNING id");
    await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, 'scim-live', 'l', ?, 1)", idp.id, me.id);
    await q("INSERT INTO invites (id, user_id, expires_at, used_at, created_at) VALUES ('unused', ?, ?, NULL, 1), ('used', ?, ?, 5, 1)", other.id, later, other.id, later);
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    await b.restoreBackup("inkledger-20200102-000000.dump", { keepSession: { id: "mine", userId: me.id, username: "restorer", deviceId: "my-dev" } });
    // An invite link replaced or used since the backup opens nothing: whoever was invited gets a new one.
    expect(await q("SELECT id FROM invites")).toEqual([{ id: "used" }]);
    // The Outlook add-in's keys too: a new one is made in Settings.
    expect(await q("SELECT id FROM mail_addin_keys")).toEqual([]);
    // Agent keys and SCIM tokens stay listed, every one revoked (one revoked before keeps its date).
    expect(await q("SELECT count(*)::int AS n FROM agent_keys WHERE key_hash LIKE 'agent-%' AND revoked_at IS NOT NULL")).toEqual([{ n: 3 }]);
    expect(await q("SELECT revoked_at FROM agent_keys WHERE key_hash = 'agent-old'")).toEqual([{ revoked_at: 5 }]);
    expect(await q("SELECT count(*)::int AS n FROM scim_tokens WHERE token_hash = 'scim-live' AND revoked_at IS NOT NULL")).toEqual([{ n: 1 }]);
    expect(await q("SELECT id, user_id FROM sessions")).toEqual([{ id: "mine", user_id: me.id }]);
    // The restorer's device stays remembered too; everyone else's goes.
    expect(await q("SELECT id, user_id, last_used_at, created_at FROM remembered_devices")).toEqual([{ id: "my-dev", user_id: me.id, last_used_at: 7, created_at: 3 }]);
    // In the backup, that id is someone else's: the session isn't handed to them.
    await b.restoreBackup("inkledger-20200102-000000.dump", { keepSession: { id: "mine", userId: other.id, username: "restorer" } });
    expect(await q("SELECT id FROM sessions")).toEqual([]);
  });

  it("after a restore nothing of the replaced data stays in memory, and no share link revoked before works again", async () => {
    const b = await import("./backup");
    const { q } = await import("./queries/connection");
    const { getAccess, setAccess } = await import("./lib/serverHosts");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('sharer', 'S', 1) RETURNING id");
    await q("INSERT INTO settings (user_id, share_link_generation) VALUES (?, 3)", u.id);
    const [later] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('sharer-later', 'L', 1) RETURNING id");
    await q("INSERT INTO settings (user_id, share_link_generation) VALUES (?, 2)", later.id);
    await setAccess({ tailscaleHost: "old.tail1.ts.net" });
    expect((await getAccess()).tailscaleHost).toBe("old.tail1.ts.net");
    // The backup: from before that host was added, and before the links were revoked twice.
    migrate.restored = async () => {
      await q("DELETE FROM server_settings WHERE key = 'access'");
      await q("UPDATE settings SET share_link_generation = 1 WHERE user_id = ?", u.id);
      // Its settings came after the backup: none in it.
      await q("DELETE FROM settings WHERE user_id = ?", later.id);
    };
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    await b.restoreBackup("inkledger-20200102-000000.dump");
    expect((await getAccess()).tailscaleHost).toBeNull();
    const [s] = await q<{ g: number }>("SELECT share_link_generation AS g FROM settings WHERE user_id = ?", u.id);
    expect(s.g).toBeGreaterThan(3);
    const [l] = await q<{ g: number }>("SELECT share_link_generation AS g FROM settings WHERE user_id = ?", later.id);
    expect(l?.g).toBeGreaterThan(2);
  });

  describe("who is on after a restore", () => {
    const NAME = "inkledger-20200102-000000.dump";
    const fed = () => fs.readFileSync(path.join(DIR, "psql-input.sql"), "utf8");
    const turnedOff = () => /UPDATE public\.users SET disabled_at = [^;]* AND id IN \(([^)]*)\);/.exec(fed())?.[1] ?? null;
    let boss: number;
    let ids: Record<string, number>;
    let corp: number;
    beforeAll(async () => {
      const { q } = await import("./queries/connection");
      fs.writeFileSync(path.join(DIR, NAME), "x");
      const made = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, disabled_at, created_at) VALUES ('oidc', 'Corp', NULL, 41), ('oidc', 'Old', 5, 42) RETURNING id");
      corp = made[0].id;
      const rows = await q<{ id: number; username: string }>(
        "INSERT INTO users (username, display_name, role, password_hash, disabled_at, created_at) VALUES ('ac-boss', 'B', 'admin', 'x', NULL, 11), ('ac-off', 'O', 'member', 'x', 5, 12), ('ac-renamed', 'R', 'member', 'x', 5, 13), ('ac-reset', 'P', 'member', 'new', NULL, 14), ('ac-demoted', 'D', 'member', 'x', NULL, 15), ('ac-same', 'S', 'member', 'x', NULL, 16), ('ac-erased', 'E', 'member', 'x', NULL, 17) RETURNING id, username",
      );
      ids = Object.fromEntries(rows.map((r) => [r.username, r.id]));
      boss = ids["ac-boss"];
      await q("DELETE FROM users WHERE id = ?", ids["ac-erased"]);
    });
    afterAll(async () => {
      fs.rmSync(path.join(DIR, "users.copy"), { force: true });
      const { q } = await import("./queries/connection");
      await q("DELETE FROM identity_providers WHERE created_at IN (41, 42)");
    });

    it("turned off, renamed or erased since stays off, in the restore's own transaction; the rest is said", async () => {
      const b = await import("./backup");
      dumpHolds([boss, "ac-boss", "admin", "x", null, 11], [ids["ac-off"], "ac-off", "member", "x", null, 12], [ids["ac-renamed"], "ac-old-name", "member", "x", null, 13], [ids["ac-reset"], "ac-reset", "member", "old", null, 14], [ids["ac-demoted"], "ac-demoted", "admin", "x", null, 15], [ids["ac-same"], "ac-same", "member", "x", null, 16], [ids["ac-erased"], "ac-erased", "member", "x", null, 17], [99_998, "ac-was-off", "member", "x", 3, 18]);
      const said = { keptOff: ["ac-off", "ac-old-name", "ac-erased"], oldPassword: ["ac-reset"], ownerAgain: ["ac-demoted"], providersOff: ["Old"] };
      expect(await b.restorePreview(NAME)).toEqual({ ...said, ask: null, owner: true });
      nextSecond();
      const out = await b.restoreBackup(NAME);
      expect(out.accounts).toEqual(said);
      // The audit keeps ids: a name there would outlive its account's erasure.
      expect(out.audited).toEqual({ keptOff: { count: 3, ids: [ids["ac-off"], ids["ac-renamed"], ids["ac-erased"]] }, ownerAgain: { count: 1, ids: [ids["ac-demoted"]] } });
      expect(turnedOff()).toBe([ids["ac-off"], ids["ac-renamed"], ids["ac-erased"]].join(", "));
      // The providers too: only those on now stay on, and none makes accounts by itself.
      expect(fed()).toMatch(new RegExp(`\\(id, created_at\\) NOT IN \\([^;]*\\(${corp}, 41\\)\\);`));
      expect(fed()).toContain("UPDATE public.identity_providers SET jit_enabled = 0");
      // Before the commit, after the dump's own rows.
      expect(fed().indexOf("UPDATE public.users SET disabled_at")).toBeGreaterThan(fed().indexOf("-- end of dump"));
      expect(fed().indexOf("UPDATE public.users SET disabled_at")).toBeLessThan(fed().indexOf("committed"));
    });

    it("a server the backup wasn't made on can't say: refused with nothing changed, until someone says who stays off", async () => {
      const b = await import("./backup");
      // The same ids, other people: made at another time.
      dumpHolds([boss, "their-boss", "admin", "x", null, 21], [ids["ac-same"], "their-ann", "member", "x", null, 22], [ids["ac-off"], "their-off", "member", "x", 3, 23]);
      expect((await b.restorePreview(NAME)).ask).toEqual([{ id: boss, name: "their-boss", owner: true }, { id: ids["ac-same"], name: "their-ann", owner: false }]);
      fs.rmSync(path.join(DIR, "psql-input.sql"), { force: true });
      const before = b.listBackups().length;
      nextSecond();
      await expect(b.restoreBackup(NAME)).rejects.toMatchObject({ kind: "accounts", message: expect.stringContaining("was turned off since") as unknown });
      await expect(b.restoreBackup(NAME, { stayOff: [boss] })).rejects.toMatchObject({ kind: "accounts", message: expect.stringContaining("their-boss") as unknown });
      expect([fs.existsSync(path.join(DIR, "psql-input.sql")), b.listBackups().length]).toEqual([false, before]);
      expect((await b.restoreBackup(NAME, { stayOff: [ids["ac-same"]] })).accounts.keptOff).toEqual(["their-ann"]);
      expect(turnedOff()).toBe(String(ids["ac-same"]));
      await b.setBackupSettings({});
    });

    it("made after the data here (an older backup restored by mistake, now undone): asked of, never called erased", async () => {
      const b = await import("./backup");
      dumpHolds([boss, "ac-boss", "admin", "x", null, 11], [ids["ac-off"], "ac-off", "member", "x", null, 12], [99_999, "ac-newer", "member", "x", null, 19]);
      expect(await b.restorePreview(NAME)).toMatchObject({ keptOff: ["ac-off"], ask: [{ id: 99_999, name: "ac-newer", owner: false }], owner: true });
      nextSecond();
      await expect(b.restoreBackup(NAME)).rejects.toMatchObject({ kind: "accounts" });
      expect((await b.restoreBackup(NAME, { stayOff: [] })).accounts.keptOff).toEqual(["ac-off"]);
    });

    it("the backup's only owner turned off since: refused, not left with nobody to turn anyone on", async () => {
      const b = await import("./backup");
      dumpHolds([ids["ac-off"], "ac-off", "admin", "x", null, 12], [ids["ac-same"], "ac-same", "member", "x", null, 16]);
      await expect(b.restoreBackup(NAME)).rejects.toMatchObject({ kind: "accounts", message: expect.stringContaining("No owner would be on") as unknown });
    });

    it("an account turned off while the restore was starting stays off too", async () => {
      const b = await import("./backup");
      const { q } = await import("./queries/connection");
      dumpHolds([boss, "ac-boss", "admin", "x", null, 11], [ids["ac-same"], "ac-same", "member", "x", null, 16]);
      const gate = path.join(DIR, "late.gate");
      const settled = syncs.settled;
      nextSecond();
      process.env.FAKE_DUMP_GATE = gate;
      try {
        const restoring = b.restoreBackup(NAME);
        // Past its first look, its safety copy under way.
        await expect.poll(() => syncs.settled).toBe(settled + 1);
        await q("UPDATE users SET disabled_at = 9 WHERE id = ?", ids["ac-same"]);
        fs.writeFileSync(gate, "go");
        expect((await restoring).accounts.keptOff).toEqual(["ac-same"]);
      } finally {
        delete process.env.FAKE_DUMP_GATE;
        fs.rmSync(gate, { force: true });
      }
      expect(turnedOff()).toBe(String(ids["ac-same"]));
    });
  });

  it("what went wrong reaches the admin as such (the production server hides internal errors' words)", async () => {
    const { q } = await import("./queries/connection");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('backup-admin', 'B', 'admin', 1) RETURNING id");
    const { appRouter } = await import("./router");
    const { getDb } = await import("./queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [user] = await getDb().select().from(users).where(eq(users.id, u.id));
    const admin = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
    // In a cluster: refused from the app, whoever asks (the other replicas would go on writing).
    const { env } = await import("./lib/env");
    env.role = "web";
    try {
      await expect(admin.backup.restore({ name: "inkledger-19990101-000000.dump" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("--restore") as unknown });
      await expect(admin.backup.offsiteRestore({ name: "inkledger-19990101-000000.dump" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      env.role = "all";
    }
    await expect(admin.backup.restore({ name: "../etc/passwd" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.backup.restore({ name: "inkledger-19990101-000000.dump" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
    fs.rmSync(path.join(DIR, "psql.pid"), { force: true });
    process.env.FAKE_RESTORE_FAIL = "1";
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // The cause, and the safety backup that undoes whatever happened.
      await expect(admin.backup.restore({ name: "inkledger-20200102-000000.dump" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
        message: expect.stringMatching(/broken archive[\s\S]*inkledger-\d{8}-\d{6}\.dump/),
      });
      // And in the server's log, as before.
      expect(logged.mock.calls.some((c) => String(c.join(" ")).includes("broken archive"))).toBe(true);
    } finally {
      delete process.env.FAKE_RESTORE_FAIL;
      logged.mockRestore();
    }
  });

  it("a dump in place is a backup made even when pruning the old ones fails", async () => {
    const b = await import("./backup");
    await b.setBackupSettings({ keep: 1 });
    // An old backup's name that can't be removed as a file.
    const stuck = path.join(DIR, "inkledger-20000101-000000.dump");
    fs.mkdirSync(stuck);
    fs.writeFileSync(path.join(stuck, "x"), "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const before = await b.getBackupState();
      nextSecond();
      const name = await b.runBackup();
      expect(fs.existsSync(path.join(DIR, name))).toBe(true);
      const after = await b.getBackupState();
      expect(after.lastErrorAt).toBe(before.lastErrorAt);
      expect(after.lastOkAt).toBeGreaterThan(before.lastOkAt ?? 0);
    } finally {
      warn.mockRestore();
      fs.rmSync(stuck, { recursive: true });
      await b.setBackupSettings({ keep: 2 });
    }
  });

  it("the dump just made is never pruned, even when an older name sorts after it", async () => {
    const b = await import("./backup");
    await b.setBackupSettings({ keep: 1 });
    // A name from before the names were in UTC, a few hours ahead of the new ones.
    const ahead = path.join(DIR, "inkledger-29991231-230000.dump");
    fs.writeFileSync(ahead, "dump");
    try {
      nextSecond();
      const name = await b.runBackup();
      expect(fs.existsSync(path.join(DIR, name))).toBe(true);
    } finally {
      fs.rmSync(ahead, { force: true });
      await b.setBackupSettings({ keep: 2 });
    }
  });

  it("a folder that can't be written is an error, not a crash", async () => {
    const b = await import("./backup");
    process.env.BACKUP_DIR = path.join(DIR, "missing");
    await expect(b.runBackup()).rejects.toThrow(/not writable/);
    expect((await b.getBackupState()).lastError).toMatch(/not writable/);
    process.env.BACKUP_DIR = DIR;
  });
});

describe("a backup ahead of this build", () => {
  it("restores when ahead only by compatible migrations; never by a breaking or unrecorded one, nor with a file changed since", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate: up } = await import("drizzle-orm/pglite/migrator");
    const { newerBackupRefused } = await import("./backup");
    const { readMigrations } = await import("./queries/migrationCompat");
    const folder = path.resolve(process.cwd(), "drizzle");
    const ms = readMigrations(folder);
    // The restored database, as psql would leave it before the commit.
    const client = new PGlite({ extensions: { pg_trgm } });
    await up(drizzle(client), { migrationsFolder: folder });
    const check = (migrations = ms) => client.exec(newerBackupRefused(migrations));
    await expect(check()).resolves.toBeDefined();
    const ahead = ms.at(-1)!.when + 1000;
    await client.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('h', $1)", [ahead]);
    await expect(check()).rejects.toThrow(/newer inkledger/);
    await client.query("INSERT INTO migration_compat (tag, hash, created_at, compatible) VALUES ('9990_next', 'h', $1, true)", [ahead]);
    await expect(check()).resolves.toBeDefined();
    await client.query("UPDATE migration_compat SET hash = 'other'");
    await expect(check()).rejects.toThrow(/newer inkledger/);
    await client.query("UPDATE migration_compat SET hash = 'h', compatible = false");
    await expect(check()).rejects.toThrow(/newer inkledger/);
    // A dump from before the registry: never ahead.
    await client.query("DROP TABLE migration_compat");
    await expect(check()).rejects.toThrow(/newer inkledger/);
    // A build that knows the migration: it must be the same file.
    const known = [...ms, { tag: "9990_next", when: ahead, sql: "", hash: "h" }];
    await expect(check(known)).resolves.toBeDefined();
    await client.query("UPDATE drizzle.__drizzle_migrations SET hash = 'edited' WHERE created_at = $1", [ahead]);
    await expect(check(known)).rejects.toThrow(/differ from this version/);
    // A migration of this build older than the backup's newest, missing: drizzle would never apply it.
    await client.query("UPDATE drizzle.__drizzle_migrations SET hash = 'h' WHERE created_at = $1", [ahead]);
    const skipping = [...ms, { tag: "9989_before", when: ahead - 500, sql: "", hash: "b" }, { tag: "9990_next", when: ahead, sql: "", hash: "h" }];
    await expect(check(skipping)).rejects.toThrow(/lacks migrations older than its newest/);
    await client.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('b', $1)", [ahead - 500]);
    await expect(check(skipping)).resolves.toBeDefined();
    // Before the registry's migration a when may have changed after it shipped: never counted as missing.
    await client.query("DELETE FROM drizzle.__drizzle_migrations WHERE created_at = $1", [ms[5].when]);
    await expect(check(skipping)).resolves.toBeDefined();
    await client.close();
  });

  it("refuses a migration from 0.3.1 on that this build doesn't know, unless recorded compatible (a canary's that never shipped)", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate: up } = await import("drizzle-orm/pglite/migrator");
    const { newerBackupRefused } = await import("./backup");
    const { readMigrations } = await import("./queries/migrationCompat");
    const folder = path.resolve(process.cwd(), "drizzle");
    const ms = readMigrations(folder);
    const client = new PGlite({ extensions: { pg_trgm } });
    await up(drizzle(client), { migrationsFolder: folder });
    // This build knows a later migration (+2000); the backup holds one it never heard of (+1000).
    const later = [...ms, { tag: "9991_next", when: ms.at(-1)!.when + 2000, sql: "", hash: "later" }];
    const abandoned = ms.at(-1)!.when + 1000;
    await client.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('gone', $1)", [abandoned]);
    await expect(client.exec(newerBackupRefused(later))).rejects.toThrow(/newer inkledger/);
    await client.query("INSERT INTO migration_compat (tag, hash, created_at, compatible) VALUES ('9990_gone', 'gone', $1, true)", [abandoned]);
    await expect(client.exec(newerBackupRefused(later))).resolves.toBeDefined();
    await client.close();
  });
});
