#!/usr/bin/env node
// What only a real Postgres shows, a connection each: writes at the same moment, access taken away while
// it is read, several processes migrating one database. The unit tests run PGlite, one connection.
// Every proof there is, one after the other, here and in CI (ci.yml, ci-local.mjs): a new one goes in this list.
//   pnpm test:db && pnpm test:races
// Only the test database (127.0.0.1:54331): each makes a database of its own there and drops it. The last
// loads dumps as production does, into a Postgres of its own (deploy/cluster.yml's), gone when it ends.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "../..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const PROOFS = [
  [process.execPath, "scripts/migrate-race.mjs", "--require"],
  [TSX, "api/code/accessRace.ts"],
  [TSX, "api/routers/memberRace.ts"],
  [TSX, "api/work/raceProof.ts"],
  [TSX, "scripts/restore-access.ts"],
];

const failed = PROOFS.filter(([run, ...args]) => spawnSync(run, args, { cwd: ROOT, stdio: "inherit" }).status !== 0);
for (const [, proof] of failed) console.error(`races: ${proof} failed`);
process.exitCode = failed.length ? 1 : 0;
