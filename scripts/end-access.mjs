#!/usr/bin/env node
// The SQL that ends the access a dump holds (lib/end-access.mjs) and keeps off whoever must stay off
// (lib/restore-accounts.mjs), for a dump loaded by hand, before the server starts on it
// (docs/it/runbook-restore.md, "Without the app"):
//   node scripts/end-access.mjs --keep-off <usernames | none> | docker exec -i <db> psql -v ON_ERROR_STOP=1 --single-transaction -U inkledger -d inkledger
// Without --keep-off it prints SQL that fails: nobody has said yet who was turned off since the dump.
import { END_ACCESS } from "./lib/end-access.mjs";
import { NO_NEW_ACCOUNTS, namesGiven, turnOffNamedSql } from "./lib/restore-accounts.mjs";

const USAGE = "Say who was turned off, or left, since the dump: --keep-off ann,bob, or --keep-off none";
try {
  const [flag, value, ...more] = process.argv.slice(2);
  if (flag !== "--keep-off" || value === undefined || more.length) throw new Error(USAGE);
  process.stdout.write(END_ACCESS + NO_NEW_ACCOUNTS + turnOffNamedSql(namesGiven(value)));
} catch (e) {
  // What reads this is a pipe into psql, which would take no SQL at all for a success.
  process.stdout.write("DO $$ BEGIN RAISE EXCEPTION 'Not done: say who stays off (--keep-off)'; END $$;\n");
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 2;
}
