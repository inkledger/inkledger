// Who sees issue work (docs/work/issue-work.md): a row is visible to its author, and to someone who
// holds its issue in their own catalogue (the ai_analyses rule, api/queries/catalogue.ts) and shares
// a team with its author (an erased author's rows: the catalogue alone). One SQL predicate, usable
// in any query on issue_work. The author's Claude Code session is the author's only: every view
// leaves it out for anyone else (api/work/view.ts).
import { and, eq, exists, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { containers, connections, issues, issueWork, teamMembers, type IssueWork } from "@db/schema";
import type { WorkFolder, WorkSession } from "@contracts/work";
import { webBaseOf as githubWeb } from "../providers/github/client";
import { webBaseOf as gitlabWeb } from "../providers/gitlab/client";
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
export function sessionFor(row: Pick<IssueWork, "authorId" | "sessionId" | "sessionTitle" | "project" | "repo" | "sourceId">, viewerId: number): WorkSession | null {
  if (row.authorId === null || row.authorId !== viewerId) return null;
  return { id: row.sessionId, title: row.sessionTitle, project: row.project, repo: row.repo, sourceId: row.sourceId };
}

/**
 * Where a row was written, as `viewerId` may see it (the row itself already visible to them): the
 * author always; anyone else only when the row names its repository and one of their own live
 * connections reaches it (`reach`, reposReachedBy). Never a folder without a repository to anyone
 * but its author: nothing then says who may know it.
 */
export function folderFor(row: Pick<IssueWork, "authorId" | "project" | "repo">, viewerId: number, reach: ReadonlySet<string>): WorkFolder | null {
  if (!row.project && !row.repo) return null;
  const mine = row.authorId !== null && row.authorId === viewerId;
  if (!mine && !(row.repo && reach.has(row.repo))) return null;
  return { name: row.project, repo: row.repo };
}

/** The web address a GitHub or GitLab connection's repositories live under; null for any other tracker. */
const webOf = (type: string, baseUrl: string): string | null => (type === "github" ? githubWeb(baseUrl) : type === "gitlab" ? gitlabWeb(baseUrl) : null);

/**
 * The repositories `userId` reaches, as repoIdentity has them ("host/path"): the repositories and
 * projects their own live GitHub and GitLab connections know (the containers synced from them, as
 * the issue lists use). Other trackers reach no repository: their plans' folders stay the author's.
 */
export async function reposReachedBy(userId: number): Promise<Set<string>> {
  const rows = await getDb()
    .select({ type: connections.type, baseUrl: connections.baseUrl, key: containers.key })
    .from(containers)
    .innerJoin(connections, eq(connections.id, containers.connectionId))
    .where(and(eq(connections.userId, userId), isNull(connections.archivedAt), inArray(connections.type, ["github", "gitlab"])));
  const out = new Set<string>();
  for (const r of rows) {
    const web = webOf(r.type, r.baseUrl);
    if (!web) continue;
    let host: string;
    try {
      host = new URL(web).hostname.toLowerCase();
    } catch {
      continue;
    }
    out.add(`${host}/${r.key.replace(/^\/+|\/+$/g, "")}`.toLowerCase());
  }
  return out;
}
