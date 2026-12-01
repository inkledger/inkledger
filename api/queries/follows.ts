// A followed project's issues, as its container feed says them (api/providers/types.ts, containerFeed),
// kept apart from the issues catalogue (project_issues). The one place feed issues are written: the
// follow pass calls it; the router only reads and marks.
import { and, count, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { connections, followedProjects, projectIssues } from "@db/schema";
import { FOLLOW_COMPLETED_KEEP_DAYS, FOLLOW_LIMITS } from "@contracts/follow";
import type { RemoteIssue } from "../providers/types";
import { getDb } from "./connection";

const CLOSED = ["done", "cancelled"];

/**
 * Stores what a feed read for one followed project. A first read is silent (nothing marked new); after it, an
 * issue never seen is new. An issue taken out of the follow comes back once its status changes, for good: the
 * mark is cleared here, so going back to that status later leaves it in.
 */
export async function storeFeedIssues(followId: number, items: readonly RemoteIssue[], o: { silent: boolean; now?: Date }): Promise<{ added: number }> {
  if (items.length === 0) return { added: 0 };
  const now = o.now ?? new Date();
  const db = getDb();
  const known = new Set(
    (await db.select({ remoteId: projectIssues.remoteId }).from(projectIssues).where(and(eq(projectIssues.followId, followId), inArray(projectIssues.remoteId, items.map((i) => i.remoteId))))).map((r) => r.remoteId),
  );
  // One row per issue (a pass may list one twice): the last word counts.
  const byId = new Map(items.map((i) => [i.remoteId, i]));
  for (const i of byId.values()) {
    const fields = {
      key: i.key,
      title: i.title,
      url: i.url,
      statusId: i.status.id,
      statusName: i.status.name,
      category: i.status.category,
      issueType: i.type.name,
      priority: i.priority?.name ?? null,
      assigneeName: i.assignees.map((a) => a.name).join(", ") || null,
      reporterName: i.reporter?.name ?? null,
      remoteCreatedAt: i.createdAt ?? null,
      remoteUpdatedAt: i.updatedAt ?? null,
      statusChangedAt: i.statusChangedAt ?? null,
      syncedAt: now,
    };
    await db
      .insert(projectIssues)
      .values({ followId, remoteId: i.remoteId, ...fields, noticedAt: o.silent ? null : now })
      .onConflictDoUpdate({
        target: [projectIssues.followId, projectIssues.remoteId],
        set: {
          ...fields,
          // Out of the follow until its status changes: changed, back in (the mark goes, so the old status no longer hides it).
          hiddenStatus: sql`CASE WHEN ${projectIssues.statusId} <> excluded.status_id THEN NULL ELSE ${projectIssues.hiddenStatus} END`,
          hiddenAt: sql`CASE WHEN ${projectIssues.statusId} <> excluded.status_id THEN NULL ELSE ${projectIssues.hiddenAt} END`,
        },
      });
  }
  return { added: [...byId.keys()].filter((id) => !known.has(id)).length };
}

/**
 * Keeps a followed project's rows bounded: completed issues closed more than FOLLOW_COMPLETED_KEEP_DAYS ago go,
 * then, past FOLLOW_LIMITS.issuesPerProject, the oldest completed ones.
 */
export async function pruneProjectIssues(followId: number, now = Date.now()): Promise<number> {
  const db = getDb();
  // No date from the tracker: when it was read closed.
  const closedAt = sql<number>`coalesce(${projectIssues.statusChangedAt}, ${projectIssues.remoteUpdatedAt}, ${projectIssues.syncedAt})`;
  const old = await db
    .delete(projectIssues)
    .where(and(eq(projectIssues.followId, followId), inArray(projectIssues.category, CLOSED), lt(closedAt, now - FOLLOW_COMPLETED_KEEP_DAYS * 86_400_000)))
    .returning({ id: projectIssues.id });
  const [{ n }] = await db.select({ n: count() }).from(projectIssues).where(eq(projectIssues.followId, followId));
  const over = n - FOLLOW_LIMITS.issuesPerProject;
  if (over <= 0) return old.length;
  const oldest = await db
    .select({ id: projectIssues.id })
    .from(projectIssues)
    .where(and(eq(projectIssues.followId, followId), inArray(projectIssues.category, CLOSED)))
    .orderBy(closedAt, projectIssues.id)
    .limit(over);
  if (oldest.length) await db.delete(projectIssues).where(inArray(projectIssues.id, oldest.map((r) => r.id)));
  return old.length + oldest.length;
}

/** New issues of the user's followed projects: arrived after the first read, not handled, not taken out of the follow. */
export async function newFollowedCount(userId: number): Promise<number> {
  const [{ n }] = await getDb()
    .select({ n: count() })
    .from(projectIssues)
    .innerJoin(followedProjects, eq(followedProjects.id, projectIssues.followId))
    // An archived connection's projects are not listed: their news isn't counted either.
    .innerJoin(connections, eq(connections.id, followedProjects.connectionId))
    .where(and(eq(followedProjects.userId, userId), sql`${connections.archivedAt} IS NULL`, isNotNull(projectIssues.noticedAt), sql`${projectIssues.handledAt} IS NULL`, sql`${projectIssues.hiddenStatus} IS NULL`));
  return n;
}
