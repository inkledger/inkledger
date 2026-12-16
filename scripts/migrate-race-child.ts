// One process of scripts/migrate-race.mjs: starts like a server does (migrations, data steps), then stops.
import { closeDb, initDb } from "../api/queries/connection";

await initDb();
await closeDb();
