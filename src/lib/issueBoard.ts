import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../api/router";
import { categoryRank } from "@contracts/categories";
import { byRelevance } from "@/lib/issues";

type Relations = inferRouterOutputs<AppRouter>["issues"]["relations"];
export type RelatedRow = Relations["children"][number];

/** A tied issue on the board: `ties` are the tracker's words for its links to the board's issue ("blocks"), none for a child or a sub-task. */
export type IssueBoardCard = { row: RelatedRow; ties: string[]; relevantAt: number | null };
/** One status of the tracker: its name and category together (two may share a name across workflows). */
export type IssueBoardColumn = { id: string; status: string; category: string; cards: IssueBoardCard[] };

const detailed = (r: RelatedRow) => r.assigneeKnown || r.updatedAt !== null;

/**
 * An issue's board: the issues it groups, its sub-tasks and its linked ones (never its parent), each once
 * with all its ties, in a column per status. Columns by category (to do first, done last), then name;
 * cards by last change, latest first, those without one last. Of two rows of an issue, the one read with
 * its details counts.
 */
export function issueBoard(r: Pick<Relations, "children" | "subtasks" | "links">): IssueBoardColumn[] {
  const found = new Map<string, { row: RelatedRow; ties: string[] }>();
  const add = (row: RelatedRow, tie?: string) => {
    const had = found.get(row.remoteId);
    const ties = had?.ties ?? [];
    found.set(row.remoteId, {
      row: had && (detailed(had.row) || !detailed(row)) ? had.row : row,
      ties: tie && !ties.includes(tie) ? [...ties, tie] : ties,
    });
  };
  for (const row of [...r.children, ...r.subtasks]) add(row);
  for (const group of r.links) for (const row of group.issues) add(row, group.label);

  const columns = new Map<string, IssueBoardColumn>();
  for (const { row, ties } of found.values()) {
    const id = `${row.category}:${row.status}`;
    const column = columns.get(id) ?? { id, status: row.status, category: row.category, cards: [] };
    column.cards.push({ row, ties, relevantAt: row.updatedAt });
    columns.set(id, column);
  }
  return [...columns.values()]
    .map(c => ({ ...c, cards: c.cards.sort(byRelevance) }))
    .sort((a, b) => categoryRank(a.category) - categoryRank(b.category) || a.status.localeCompare(b.status));
}

/** Whether an issue has a board: something other than its parent. */
export const hasIssueBoard = (r: Pick<Relations, "children" | "subtasks" | "links">) =>
  r.children.length > 0 || r.subtasks.length > 0 || r.links.some(g => g.issues.length > 0);
