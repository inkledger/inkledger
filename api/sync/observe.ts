// What a pass of a connection changed, seen from the catalogue: every
// difference in status, assignee, priority or title goes to the issue's
// activity, and the user's news (assigned to me, a priority raised, a due
// date close…) to the notifications, the same rules as Jira's own pass.
// The first pass only records: an empty catalogue has nothing to compare.
import { activity, type Connection } from "@db/schema";
import { getDb } from "../queries/connection";
import { detectNotifications, insertNotifications, issueRows, snapshotOf } from "../routers/notifications";
import type { IssuePassResult } from "./issues";

/** The fields a difference is noted for, as the activity names them. */
const WATCHED = ["status", "assigneeName", "priority", "summary"] as const;
const FIELD: Record<(typeof WATCHED)[number], string> = { status: "status", assigneeName: "assignee", priority: "priority", summary: "summary" };

/** Runs a pass of the connection, then records what it changed (the catalogue read again only when it touched something). */
export async function observePass<R extends Pick<IssuePassResult, "seen" | "gone" | "missing">>(conn: Pick<Connection, "id" | "userId" | "remoteAccountId">, pass: () => Promise<R>): Promise<R> {
  const startedAt = Date.now();
  const before = await issueRows(conn.userId, conn.id);
  const result = await pass();
  if (before.length === 0) return result;
  const after = result.seen + result.gone + result.missing > 0 ? await issueRows(conn.userId, conn.id) : before;
  const byId = new Map(before.map((r) => [r.id, r]));
  const at = new Date();
  const changes: (typeof activity.$inferInsert)[] = [];
  for (const now of after) {
    const was = byId.get(now.id);
    if (!was) continue;
    for (const f of WATCHED) {
      if ((was[f] ?? "") !== (now[f] ?? "")) changes.push({ itemId: now.id, connectionId: conn.id, at, field: FIELD[f], fromValue: was[f] || null, toValue: now[f] || null });
    }
  }
  if (changes.length > 0) await getDb().insert(activity).values(changes);
  const stored = await insertNotifications(conn.userId, detectNotifications(snapshotOf(before), snapshotOf(after), conn.remoteAccountId, conn.id, startedAt, { watch: false }), Date.now());
  // Issues newly assigned to someone who plans them automatically: a run each; unassigned: their waiting runs end (database only, never fails the pass).
  if (stored.some((n) => n.kind === "assigned" || n.kind === "unassigned")) await (await import("../ai/planning/trigger")).planOnAssignedSafely(conn.userId, stored);
  return result;
}
