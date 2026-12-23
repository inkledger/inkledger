// Containers (projects, repositories, boards…) of a connection, found by
// their id on the service; one known only by its key (from before
// containers, or the Jira path) is taken over and gets its real id.
import { and, desc, eq, like, sql } from "drizzle-orm";
import { containers } from "@db/schema";
import type { ContainerRef } from "../providers/types";
import { callMeta } from "../lib/callMeta";
import { getDb } from "./connection";

type Lists = { containers?: (meta: ReturnType<typeof callMeta>) => Promise<ContainerRef[]> };

/** What each connection's tracker listed, kept ten minutes: some take several calls to say it. */
const LISTED_MS = 10 * 60_000;
const listed = new Map<number, { at: number; list: ContainerRef[] }>();

/**
 * A connection's containers as its tracker lists them, read at most every ten minutes (`fresh`:
 * read now); null when it can't list them or doesn't answer (never kept: the next one asks again).
 */
export async function listedContainers(connectionId: number, tracker: Lists | null, purpose: string, o: { fresh?: boolean } = {}): Promise<ContainerRef[] | null> {
  const kept = listed.get(connectionId);
  if (kept && !o.fresh && kept.at > Date.now() - LISTED_MS) return kept.list;
  if (!tracker?.containers) return null;
  try {
    const list = await tracker.containers(callMeta(purpose));
    listed.set(connectionId, { at: Date.now(), list });
    return list;
  } catch (e) {
    console.warn(`[${purpose}] containers of connection ${connectionId}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * The container's id when the connection already knows it (by its id on the service, else by its key),
 * else null: never made here (an issue only read live, not in the catalogue, writes nothing).
 */
export async function knownContainerId(connectionId: number, c: { remoteId?: string; key: string }): Promise<number | null> {
  const db = getDb();
  const by = async (where: ReturnType<typeof eq>) =>
    (await db.select({ id: containers.id }).from(containers).where(and(eq(containers.connectionId, connectionId), where)).orderBy(desc(containers.id)).limit(1))[0]?.id ?? null;
  return (c.remoteId !== undefined ? await by(eq(containers.remoteId, c.remoteId)) : null) ?? (c.key ? await by(eq(containers.key, c.key)) : null);
}

export async function ensureContainer(connectionId: number, c: ContainerRef): Promise<number> {
  const db = getDb();
  const fields = { key: c.key, name: c.name, kind: c.kind, avatarUrl: c.avatarUrl ?? null, ...(c.group !== undefined ? { groupName: c.group } : {}) };
  const [known] = await db
    .update(containers)
    .set(fields)
    .where(and(eq(containers.connectionId, connectionId), eq(containers.remoteId, c.remoteId)))
    .returning({ id: containers.id });
  if (known) return known.id;
  const [byKey] = await db
    .update(containers)
    .set({ ...fields, remoteId: c.remoteId })
    .where(and(eq(containers.connectionId, connectionId), eq(containers.key, c.key), like(containers.remoteId, "key:%")))
    .returning({ id: containers.id });
  if (byKey) return byKey.id;
  const [made] = await db
    .insert(containers)
    .values({ connectionId, remoteId: c.remoteId, ...fields })
    .onConflictDoUpdate({ target: [containers.connectionId, containers.remoteId], set: fields })
    .returning({ id: containers.id });
  return made.id;
}

/** Rows of one statement: well below Postgres' 65535 parameters. */
const BATCH = 1000;

/** A whole list as ensureContainer leaves each one, in a few statements whatever its length; one left as it was is not written. */
export async function ensureContainers(connectionId: number, list: readonly ContainerRef[]): Promise<void> {
  // One given twice counts once, as it was said last.
  const all = [...new Map(list.map((c) => [c.remoteId, c])).values()];
  // A group not given stays what it was: those are written apart.
  const lists = [all.filter((c) => c.group !== undefined), all.filter((c) => c.group === undefined)];
  await getDb().transaction(async (tx) => {
    for (const grouped of lists) {
      const withGroup = grouped === lists[0];
      for (let i = 0; i < grouped.length; i += BATCH) {
        const batch = grouped.slice(i, i + BATCH);
        // Known only by its key: it takes its real id, unless a container has that id already.
        const byKey = sql.join(batch.map((c) => sql`(${c.key}::text, ${c.remoteId}::text)`), sql`, `);
        await tx.execute(sql`
          UPDATE containers c SET remote_id = v.remote_id FROM (VALUES ${byKey}) AS v(key, remote_id)
          WHERE c.connection_id = ${connectionId} AND c.key = v.key AND c.remote_id LIKE 'key:%'
            AND NOT EXISTS (SELECT 1 FROM containers k WHERE k.connection_id = ${connectionId} AND k.remote_id = v.remote_id)`);
        await tx
          .insert(containers)
          .values(batch.map((c) => ({ connectionId, remoteId: c.remoteId, key: c.key, name: c.name, kind: c.kind, avatarUrl: c.avatarUrl ?? null, groupName: c.group ?? null })))
          .onConflictDoUpdate({
            target: [containers.connectionId, containers.remoteId],
            set: { key: sql`excluded.key`, name: sql`excluded.name`, kind: sql`excluded.kind`, avatarUrl: sql`excluded.avatar_url`, ...(withGroup ? { groupName: sql`excluded.group_name` } : {}) },
            setWhere: sql`(${containers.key}, ${containers.name}, ${containers.kind}, ${containers.avatarUrl}${withGroup ? sql`, ${containers.groupName}` : sql``})
              IS DISTINCT FROM (excluded.key, excluded.name, excluded.kind, excluded.avatar_url${withGroup ? sql`, excluded.group_name` : sql``})`,
          });
      }
    }
  });
}
