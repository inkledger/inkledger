// Containers (projects, repositories, boards…) of a connection, found by
// their id on the service; one known only by its key (from before
// containers, or the Jira path) is taken over and gets its real id.
import { and, desc, eq, like } from "drizzle-orm";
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
