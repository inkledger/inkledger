import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A backup's outcome is merged into the state another writer changed at the same moment
// (a drill, a failed run, an admin), never written over it from an older read.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-backup-state-"));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-backup-state-bin-"));
fs.writeFileSync(path.join(BIN, "pg_dump"), `#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) echo dump > "\${a#--file=}";; esac; done\n`, { mode: 0o755 });
process.env.DATABASE_URL = ":memory:";
process.env.BACKUP_DIR = DIR;
process.env.PG_DUMP_BIN = path.join(BIN, "pg_dump");
process.env.AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-backup-state-audit-"));

const STATE = "backup.state";
/** The other writer: changes the state once, as the backup's own access to it begins. */
let other: (() => Promise<unknown>) | null = null;

vi.mock("./lib/serverSettings", async (importOriginal) => {
  const real = await importOriginal<typeof import("./lib/serverSettings")>();
  const meanwhile = async () => {
    const w = other;
    other = null;
    if (w) await w();
  };
  return {
    ...real,
    getServerSetting: async <T,>(key: string, fallback: T): Promise<T> => {
      const value = await real.getServerSetting(key, fallback);
      if (key === STATE) await meanwhile();
      return value;
    },
    updateServerSetting: async <T,>(key: string, fallback: T, change: (current: T) => T): Promise<T> => {
      if (key === STATE) await meanwhile();
      return real.updateServerSetting(key, fallback, change);
    },
  };
});

describe("a backup's recorded outcome", () => {
  it("keeps what another writer recorded at the same time", async () => {
    await (await import("./queries/connection")).resetDbForTests();
    const { updateServerSetting } = await import("./lib/serverSettings");
    const b = await import("./backup");
    other = () => updateServerSetting<Record<string, unknown>>(STATE, {}, (s) => ({ ...s, lastError: "drill failed", lastErrorAt: 42 }));
    await b.runBackup();
    const state = await b.getBackupState();
    expect(state.lastErrorAt).toBe(42);
    expect(state.lastOkAt).not.toBeNull();
  });
});
