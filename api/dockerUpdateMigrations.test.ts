import { describe, expect, it } from "vitest";
import { migratedByUpdate, readApplied, rollbackNeedsRestore, type Applied } from "../scripts/lib/migration-compat.mjs";

const answers = (byTable: Record<string, { status: number; stdout?: string; stderr?: string }>) => (sql: string) =>
  sql.includes("migration_compat") ? byTable.registry! : byTable.applied!;

describe("docker-update: what the update migrated (scripts/lib/migration-compat.mjs)", () => {
  it("reads rows and the registry; a database never migrated has none; anything else unreadable is null", () => {
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n200 b\n" }, registry: { status: 0, stdout: "200 b t\n" } }))).toEqual({
      rows: [{ createdAt: 100, hash: "a" }, { createdAt: 200, hash: "b" }],
      registry: [{ createdAt: 200, hash: "b", compatible: true }],
    });
    expect(readApplied(answers({ applied: { status: 1, stderr: 'relation "drizzle.__drizzle_migrations" does not exist' } }))).toEqual({ rows: [], registry: [] });
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n" }, registry: { status: 1, stderr: 'relation "migration_compat" does not exist' } }))).toEqual({ rows: [{ createdAt: 100, hash: "a" }], registry: [] });
    expect(readApplied(answers({ applied: { status: 2, stderr: "connection refused" } }))).toBeNull();
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n" }, registry: { status: 1, stderr: "permission denied" } }))).toBeNull();
  });

  const before: Applied = { rows: [{ createdAt: 100, hash: "a" }], registry: [] };
  const after = (compatible: boolean): Applied => ({
    rows: [{ createdAt: 100, hash: "a" }, { createdAt: 200, hash: "b" }],
    registry: [{ createdAt: 200, hash: "b", compatible }],
  });

  it("only compatible migrations applied: the previous image runs on the database, no restore", () => {
    expect(migratedByUpdate(before, after(true))).toEqual([{ createdAt: 200, hash: "b" }]);
    expect(rollbackNeedsRestore(before, after(true))).toBe(false);
    expect(rollbackNeedsRestore(before, before)).toBe(false);
  });

  it("a breaking or unrecorded migration, or a reading that failed, restores the dump", () => {
    expect(rollbackNeedsRestore(before, after(false))).toBe(true);
    expect(rollbackNeedsRestore(before, { ...after(true), registry: [] })).toBe(true);
    expect(rollbackNeedsRestore(before, null)).toBe(true);
    expect(rollbackNeedsRestore(null, after(true))).toBe(true);
  });

  it("with the new image's journal, a row another process applied isn't the update's", () => {
    expect(migratedByUpdate(before, after(false), [100, 300])).toEqual([]);
    expect(rollbackNeedsRestore(before, after(false), [100, 300])).toBe(false);
    expect(rollbackNeedsRestore(before, after(false), [100, 200])).toBe(true);
  });
});
