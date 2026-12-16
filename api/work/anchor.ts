// An issue as its work and its AI runs are anchored (stable when it moves). Lives here so the agent API and issue work never import the AI layer.
import { and, eq } from "drizzle-orm";
import { issues, type Connection } from "@db/schema";
import { getDb } from "../queries/connection";

/** A tracker, as a scope and an analysis name it. */
export type Tracker = { trackerType: string; trackerBase: string };
/** An issue as its work and its runs name it: its tracker and its id there. */
export type Anchor = Tracker & { remoteId: string };

/** The issue row a person holds for a key on a connection (what planning reads of it). */
export async function issueRowOf(userId: number, connectionId: number, key: string) {
  const [row] = await getDb()
    .select({ remoteId: issues.remoteId, key: issues.key, summary: issues.summary, projectKey: issues.projectKey, category: issues.category, hidden: issues.hidden, remoteUpdatedAt: issues.remoteUpdatedAt })
    .from(issues)
    .where(and(eq(issues.userId, userId), eq(issues.connectionId, connectionId), eq(issues.key, key)))
    .limit(1);
  return row ?? null;
}
export type IssueRow = NonNullable<Awaited<ReturnType<typeof issueRowOf>>>;

export const anchorOf = (conn: Pick<Connection, "type" | "baseUrl">, remoteId: string): Anchor => ({ trackerType: conn.type, trackerBase: conn.baseUrl, remoteId });
