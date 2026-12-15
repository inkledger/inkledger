// Who sees issue work (docs/work/issue-work.md): a row is visible to its author, and to someone who
// holds its issue in their own catalogue (the ai_analyses rule, api/queries/catalogue.ts) and shares
// a team with its author (an erased author's rows: the catalogue alone). One SQL predicate, usable
// in any query on issue_work. The author's Claude Code session is the author's only: every view
// leaves it out for anyone else (api/work/view.ts).
import { and, eq, exists, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { connections, issues, issueWork, teamMembers, type IssueWork } from "@db/schema";
import type { WorkSession } from "@contracts/work";
import { getDb } from "../queries/connection";
import { holdsAnchor } from "../queries/catalogue";

const mate = alias(teamMembers, "work_mate");

/** `userId` holds the row's issue in their own catalogue, on a live connection (correlated on issue_work). */
export function holdsRowIssue(userId: number): SQL {
  return exists(
    getDb()
      .select({ one: sql`1` })
      .from(issues)
      .innerJoin(connections, eq(connections.id, issues.connectionId))
      .where(and(eq(issues.userId, userId), holdsAnchor({ trackerType: issueWork.trackerType, trackerBase: issueWork.trackerBase, remoteId: issueWork.remoteId }))),
  );
}

/** `userId` shares at least one team with the row's author (correlated on issue_work). */
export function sharesTeamWithAuthor(userId: number): SQL {
  return exists(
    getDb()
      .select({ one: sql`1` })
      .from(teamMembers)
      .innerJoin(mate, eq(mate.teamId, teamMembers.teamId))
      .where(and(eq(teamMembers.userId, userId), eq(mate.userId, issueWork.authorId))),
  );
}

/** The rows of issue_work `userId` may see: their own, or (held in their catalogue and (no author, or a teammate's)). */
export function visibleTo(userId: number): SQL {
  return or(eq(issueWork.authorId, userId), and(holdsRowIssue(userId), or(isNull(issueWork.authorId), sharesTeamWithAuthor(userId)))) as SQL;
}

/** The author's session on a row, or null for anyone else. */
export function sessionFor(row: Pick<IssueWork, "authorId" | "sessionId" | "sessionTitle" | "project" | "sourceId">, viewerId: number): WorkSession | null {
  if (row.authorId === null || row.authorId !== viewerId) return null;
  return { id: row.sessionId, title: row.sessionTitle, project: row.project, sourceId: row.sourceId };
}
