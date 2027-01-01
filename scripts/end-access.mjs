#!/usr/bin/env node
// The SQL that ends the access a dump holds (lib/end-access.mjs), for one loaded by hand, before the server
// starts on it (docs/it/runbook-restore.md, "Without the app"):
//   node scripts/end-access.mjs | docker exec -i <db> psql -v ON_ERROR_STOP=1 --single-transaction -U inkledger -d inkledger
import { END_ACCESS } from "./lib/end-access.mjs";

process.stdout.write(END_ACCESS);
