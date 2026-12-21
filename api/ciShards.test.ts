// scripts/lib/ci-shards.mjs: how pnpm ci:local reads its browser-test shards' results.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { forgetShards, shardPassed } from "../scripts/lib/ci-shards.mjs";

describe("ci:local's browser-test shards", () => {
  it("an earlier run's results are gone before a run: a shard that never runs now reads as failed", () => {
    const logs = mkdtempSync(path.join(tmpdir(), "ci-shards-"));
    try {
      for (const f of ["e2e-1.exit", "e2e-2.exit"]) writeFileSync(path.join(logs, f), "0\n");
      writeFileSync(path.join(logs, "e2e-1.retried"), "");
      writeFileSync(path.join(logs, "e2e-1.log"), "kept");
      expect(shardPassed(logs, 1)).toBe(true);
      forgetShards(logs);
      expect(shardPassed(logs, 1)).toBe(false);
      expect(shardPassed(logs, 2)).toBe(false);
      expect(readdirSync(logs)).toEqual(["e2e-1.log"]);
      writeFileSync(path.join(logs, "e2e-2.exit"), "1\n");
      expect(shardPassed(logs, 2)).toBe(false);
    } finally {
      rmSync(logs, { recursive: true, force: true });
    }
  });
});
