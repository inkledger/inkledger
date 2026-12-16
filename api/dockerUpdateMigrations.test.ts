import { describe, expect, it } from "vitest";
import { migratedByUpdate, readApplied, rollbackNeedsRestore, type Applied } from "../scripts/lib/migration-compat.mjs";

type Answer = { status: number; stdout?: string; stderr?: string };
const answers = (byTable: Record<string, Answer>) => (sql: string): Answer =>
  (sql.includes("migration_compat") ? byTable.registry : sql.includes("server_settings") ? byTable.steps : byTable.applied) ?? { status: 0, stdout: "" };

describe("docker-update: what the update migrated (scripts/lib/migration-compat.mjs)", () => {
  it("reads rows and the registry; a database never migrated has none; anything else unreadable is null", () => {
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n200 b\n" }, registry: { status: 0, stdout: "200 b t\n" }, steps: { status: 0, stdout: '["x"]\n' } }))).toEqual({
      rows: [{ createdAt: 100, hash: "a" }, { createdAt: 200, hash: "b" }],
      registry: [{ createdAt: 200, hash: "b", compatible: true }],
      dataSteps: '["x"]',
    });
    expect(readApplied(answers({ applied: { status: 1, stderr: 'relation "drizzle.__drizzle_migrations" does not exist' } }))).toEqual({ rows: [], registry: [], dataSteps: "" });
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n" }, registry: { status: 1, stderr: 'relation "migration_compat" does not exist' } }))).toEqual({ rows: [{ createdAt: 100, hash: "a" }], registry: [], dataSteps: "" });
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n" }, steps: { status: 2, stderr: "timeout" } }))).toBeNull();
    expect(readApplied(answers({ applied: { status: 2, stderr: "connection refused" } }))).toBeNull();
    expect(readApplied(answers({ applied: { status: 0, stdout: "100 a\n" }, registry: { status: 1, stderr: "permission denied" } }))).toBeNull();
  });

  const before: Applied = { rows: [{ createdAt: 100, hash: "a" }], registry: [], dataSteps: '["x"]' };
  const after = (compatible: boolean): Applied => ({
    rows: [{ createdAt: 100, hash: "a" }, { createdAt: 200, hash: "b" }],
    registry: [{ createdAt: 200, hash: "b", compatible }],
    dataSteps: '["x"]',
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

  it("a data step the update ran restores the dump, even with only compatible migrations", () => {
    expect(rollbackNeedsRestore(before, { ...after(true), dataSteps: '["x","y"]' })).toBe(true);
    expect(rollbackNeedsRestore(before, { ...before, dataSteps: '["x","y"]' })).toBe(true);
  });

  it("with the new image's journal, a row another process applied isn't the update's", () => {
    expect(migratedByUpdate(before, after(false), [100, 300])).toEqual([]);
    expect(rollbackNeedsRestore(before, after(false), [100, 300])).toBe(false);
    expect(rollbackNeedsRestore(before, after(false), [100, 200])).toBe(true);
  });
});
