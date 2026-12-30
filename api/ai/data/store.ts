// The databases issue planning read before 0.3.7. Nothing reads one any more: their stored role
// passwords (sealed, scope ai:db:<id>) stay until an administrator deletes them.
import { asc, eq } from "drizzle-orm";
import { aiDataSources } from "@db/schema";
import { getDb } from "../../queries/connection";

export const dataScope = (id: number) => `ai:db:${id}`;

/** What is left of one, by name: never its address beyond that, never its password. */
export type StoredDataSource = { id: number; name: string };

export async function storedDataSources(): Promise<StoredDataSource[]> {
  return getDb().select({ id: aiDataSources.id, name: aiDataSources.name }).from(aiDataSources).orderBy(asc(aiDataSources.name));
}

/** One deleted, with its password; what it was (for the audit log), or null when there is none. */
export async function deleteData(id: number) {
  const [row] = await getDb()
    .delete(aiDataSources)
    .where(eq(aiDataSources.id, id))
    .returning({ id: aiDataSources.id, name: aiDataSources.name, host: aiDataSources.host, database: aiDataSources.database, login: aiDataSources.login });
  return row ?? null;
}
