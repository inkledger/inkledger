// Issue planning on assignment (docs/work/ai-layer.md §7): a sync that raised "assigned" for
// someone whose policy plans automatically queues a run for each such issue. It runs inside the
// sync, after the notifications are stored, and reads only the database (the worker reads the
// tracker): never awaited for long, and a failure is logged, never the sync's.
import { and, eq, isNull, or } from "drizzle-orm";
import { aiAnalyses, aiUserSettings, connections } from "@db/schema";
import { isClosed } from "@contracts/categories";
import { getDb } from "../../queries/connection";
import { holds, userById, withAccess } from "../../queries/accounts";
import type { InsertedNotification } from "../../routers/notifications";
import { policyOf } from "../policy";
import { enqueue, issueRowOf, QUEUE_CAP, SERVER_PAY_MODES, tellViewers } from "./store";
import { kickPlanning } from "./worker";

/** Runs queued for a person's newly assigned issues (none when their policy doesn't plan automatically). */
export async function planOnAssigned(userId: number, stored: readonly InsertedNotification[]): Promise<number> {
  const assigned = stored.filter((n): n is InsertedNotification & { connectionId: number } => n.kind === "assigned" && n.connectionId !== null);
  if (assigned.length === 0) return 0;
  const found = await userById(userId);
  if (!found || found.disabledAt) return 0;
  const user = await withAccess(found);
  if (!holds(user, "useAi")) return 0;
  const [{ policy }, [prefs]] = await Promise.all([policyOf(user), getDb().select().from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1)]);
  if (!policy || policy.planningTrigger !== "auto" || prefs?.autoPlanOptOut) return 0;
  let queued = 0;
  // The cap bounds the runs queued, not the notifications read: a closed or hidden issue first never hides an open one after it.
  for (const n of assigned) {
    if (queued >= QUEUE_CAP) break;
    const [conn] = await getDb()
      .select()
      .from(connections)
      .where(and(eq(connections.id, n.connectionId), eq(connections.userId, userId), isNull(connections.archivedAt)))
      .limit(1);
    const row = conn ? await issueRowOf(userId, conn.id, n.issueKey) : null;
    if (!conn || !row || row.hidden || isClosed(row.category)) continue;
    const out = await enqueue(user, conn, row, "assigned");
    // A project without a scope is this issue's; anything else (the queue full, the person refused) holds for the rest too.
    if (out.kind === "full" || (out.kind === "refused" && out.refusal !== "noScope")) break;
    if (out.kind === "queued") {
      queued++;
      if (SERVER_PAY_MODES.includes(out.run.payMode as never)) kickPlanning();
    }
  }
  return queued;
}

/**
 * Runs a person's assignment queued and nobody started, for issues no longer assigned to them:
 * cancelled (a run under way ends; a plan already written stays everyone's).
 */
export async function cancelOnUnassigned(userId: number, stored: readonly InsertedNotification[]): Promise<number> {
  // The issue on the tracker the notification came from: the same key on another of the person's trackers is another issue.
  const gone = stored.filter((n) => n.kind === "unassigned").map((n) => (n.connectionId === null ? eq(aiAnalyses.issueKey, n.issueKey) : and(eq(aiAnalyses.issueKey, n.issueKey), eq(aiAnalyses.connectionId, n.connectionId))));
  if (gone.length === 0) return 0;
  const ended = await getDb()
    .update(aiAnalyses)
    .set({ status: "cancelled", errorCode: "unassigned", finishedAt: new Date(), leaseUntil: null, nextAttemptAt: null })
    .where(and(eq(aiAnalyses.requestedBy, userId), eq(aiAnalyses.trigger, "assigned"), eq(aiAnalyses.status, "queued"), or(...gone)))
    .returning();
  for (const run of ended) await tellViewers(run);
  return ended.length;
}

/** planOnAssigned (and cancelOnUnassigned) for a sync: logged and swallowed, so issue planning can never fail a sync. */
export async function planOnAssignedSafely(userId: number, stored: readonly InsertedNotification[]): Promise<void> {
  if (!stored.some((n) => n.kind === "assigned" || n.kind === "unassigned")) return;
  try {
    await cancelOnUnassigned(userId, stored);
    await planOnAssigned(userId, stored);
  } catch (e) {
    console.warn(`[ai] planning on assignment skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}
