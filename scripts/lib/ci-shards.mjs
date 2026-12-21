// pnpm ci:local's browser-test shards: each writes its exit code (e2e-<n>.exit) and, when its failed
// tests needed a second run, a mark (e2e-<n>.retried) into the run's logs folder, which a commit's runs share.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const RESULT = /^e2e-\d+\.(exit|retried|rerun\.json)$/;

/** An earlier run's shard results gone, before a run: a shard that doesn't get to run now reads as failed. */
export function forgetShards(logs) {
  for (const f of readdirSync(logs)) if (RESULT.test(f)) rmSync(join(logs, f), { force: true });
}

/** Whether shard `n` ended with exit code 0 in this run (no exit file: it never got there). */
export function shardPassed(logs, n) {
  try {
    return readFileSync(join(logs, `e2e-${n}.exit`), "utf8").trim() === "0";
  } catch {
    return false;
  }
}
