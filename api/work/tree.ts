// Notes › Work's tree (docs/work/issue-work.md, batch 4): every plan and resolution the caller may see,
// grouped by issue as the vault's folders were, without plan text. Each issue carries the key and title
// of the caller's own catalogue row (never the tracker), the connection to read it with, the state over
// every row the caller sees, and whether it was verified. Filters and search are the page's: the tree
// is read whole, so a folder's state never depends on a filter.
import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, inArray, isNull } from "drizzle-orm";
import { connections, issues, issueWork, issueWorkIssues, teamMembers, teams, type IssueWork } from "@db/schema";
import { DEFAULT_WORK_KINDS, WORK_TREE_MAX, type WorkKind, type WorkTreeIssue, type WorkTreeTeam, type WorkTreeView } from "@contracts/work";
import { getDb } from "../queries/connection";
import { visibleTo } from "./access";
import { issueState } from "./store";
import { authorPeople, linkContext, peopleOf, reachFor, resolvedPlans, tagsOf, workView } from "./view";

type Anchored = { trackerType: string; trackerBase: string; remoteId: string };

/** An anchor as one opaque, stable id (the tree's folder id, kept in the page's URL). */
export const treeIdOf = (a: Anchored): string => createHash("sha256").update(`${a.trackerType}\0${a.trackerBase}\0${a.remoteId}`).digest("hex").slice(0, 16);

const anchorKey = (a: Anchored) => JSON.stringify([a.trackerType, a.trackerBase, a.remoteId]);

const { planText, ...lean } = getTableColumns(issueWork);
void planText;

/** The tree `userId` sees: issues with their rows (oldest first), their authors, tags and the caller's teams. */
export async function workTree(userId: number, kinds: readonly WorkKind[] = DEFAULT_WORK_KINDS): Promise<WorkTreeView> {
  const db = getDb();
  const read = await db
    .select(lean)
    .from(issueWork)
    .where(visibleTo(userId))
    .orderBy(desc(issueWork.updatedAt), desc(issueWork.id))
    .limit(WORK_TREE_MAX + 1);
  const truncated = read.length > WORK_TREE_MAX;
  // The newest changes kept, then read oldest first (as an issue's own rows are).
  const rows: IssueWork[] = read
    .slice(0, WORK_TREE_MAX)
    .map((r) => ({ ...r, planText: "" }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.kind.localeCompare(b.kind) || a.number - b.number);
  const remoteIds = [...new Set(rows.map((r) => r.remoteId))];
  const authorIds = [...new Set(rows.map((r) => r.authorId).filter((id): id is number => id !== null))];
  const [infos, held, people, mine, resolved, links, reach] = await Promise.all([
    remoteIds.length ? db.select().from(issueWorkIssues).where(inArray(issueWorkIssues.remoteId, remoteIds)) : [],
    remoteIds.length
      ? db
          .select({ type: connections.type, base: connections.baseUrl, remoteId: issues.remoteId, key: issues.key, summary: issues.summary, status: issues.status, url: issues.url, connectionId: issues.connectionId })
          .from(issues)
          .innerJoin(connections, eq(connections.id, issues.connectionId))
          .where(and(eq(issues.userId, userId), isNull(connections.archivedAt), inArray(issues.remoteId, remoteIds)))
          .orderBy(asc(issues.connectionId))
      : [],
    // Names for the views: the authors, and who asked and answered questions (not authors for the selector).
    authorPeople([...authorIds, ...peopleOf(rows)]),
    db.select({ id: teams.id, name: teams.name }).from(teamMembers).innerJoin(teams, eq(teams.id, teamMembers.teamId)).where(eq(teamMembers.userId, userId)).orderBy(asc(teams.name)),
    resolvedPlans(rows.filter((r) => r.kind === "plan").map((r) => r.id)),
    linkContext(rows, userId),
    // The repositories the caller reaches: whose folders they may see on others' rows.
    reachFor(rows, userId),
  ]);
  const infoOf = new Map(infos.map((i) => [anchorKey(i), i]));
  const heldOf = new Map<string, (typeof held)[number]>();
  for (const h of held) {
    const k = anchorKey({ trackerType: h.type, trackerBase: h.base, remoteId: h.remoteId });
    if (!heldOf.has(k)) heldOf.set(k, h);
  }
  const groups = new Map<string, IssueWork[]>();
  for (const r of rows) {
    const k = anchorKey(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const out: WorkTreeIssue[] = [...groups.entries()].filter(([, group]) => group.some((r) => kinds.includes(r.kind as WorkKind))).map(([k, group]) => {
    const first = group[0];
    const own = heldOf.get(k);
    // The key a row was saved with may be an older one (a moved issue): the newest row's, else.
    const newest = group.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    // Where the issue stands reads every row (plans and resolutions); the rows shown are the kinds asked.
    const items = group.filter((r) => kinds.includes(r.kind as WorkKind)).map((r) => workView(r, userId, { ...people, resolved, links, reach }, { full: false }));
    const info = infoOf.get(k);
    return {
      id: treeIdOf(first),
      issueKey: own?.key ?? newest.issueKey,
      connectionId: own?.connectionId ?? null,
      title: own?.summary || null,
      state: issueState(group, links.covered),
      verifiedAt: info?.verifiedAt?.getTime() ?? null,
      openQuestions: items.reduce((n, i) => n + i.openQuestions, 0),
      trackerStatus: own?.status || null,
      url: own?.url || null,
      updatedAt: Math.max(info?.updatedAt.getTime() ?? 0, ...items.map((i) => i.updatedAt)),
      items,
    };
  });
  const memberRows = mine.length && authorIds.length ? await db.select({ teamId: teamMembers.teamId, userId: teamMembers.userId }).from(teamMembers).where(and(inArray(teamMembers.teamId, mine.map((m) => m.id)), inArray(teamMembers.userId, authorIds))) : [];
  const teamList: WorkTreeTeam[] = mine.map((m) => ({ id: m.id, name: m.name, memberIds: memberRows.filter((r) => r.teamId === m.id).map((r) => r.userId) }));
  return {
    issues: out,
    authors: authorIds.map((id) => ({ id, name: people.names.get(id) ?? "" })).sort((a, b) => a.name.localeCompare(b.name)),
    tags: [...new Set(rows.flatMap((r) => tagsOf(r)))].sort(),
    teams: teamList,
    truncated,
  };
}
