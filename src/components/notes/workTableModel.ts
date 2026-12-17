// Notes › Work's tables (docs/work/issue-work.md, batch 7), pure: the overview tables the vault's
// Obsidian Base had ("Da controllare", "Issue", "Piani", "Risoluzioni", "Per autore"), each with its
// filter, grouping and columns, over the whole tree the caller sees: never narrowed by the tree's
// view, Open/Resolved scope or filters (the server already left out what the caller may not see).
import {
  ISSUE_STATES,
  WORK_STATUSES,
  type WorkItemView,
  type WorkTreeIssue,
  type WorkTreeView,
} from "@contracts/work";
import { folderLabel, itemLabel, noteTarget, type WorkLabels } from "./workTreeModel";

export const WORK_TABLES = [
  "check",
  "issues",
  "plans",
  "resolutions",
  "authors",
] as const;
export type WorkTable = (typeof WORK_TABLES)[number];

export const TABLE_COLUMNS = [
  "name",
  "title",
  "verified",
  "state",
  "trackerStatus",
  "relation",
  "authors",
  "tags",
  "topic",
  "author",
  "folder",
  "session",
  "resume",
  "revisionOf",
  "plan",
  "updated",
  "date",
] as const;
export type TableColumn = (typeof TABLE_COLUMNS)[number];

/** Each table's columns, in the Base's order (file.name first). */
export const COLUMNS_OF: Record<WorkTable, readonly TableColumn[]> = {
  check: [
    "name",
    "title",
    "verified",
    "state",
    "trackerStatus",
    "relation",
    "updated",
  ],
  issues: [
    "name",
    "title",
    "verified",
    "state",
    "trackerStatus",
    "authors",
    "tags",
    "updated",
  ],
  // The issue's title beside its key, and where each was written (the folder, when the caller may see it).
  plans: [
    "name",
    "title",
    "topic",
    "author",
    "folder",
    "session",
    "resume",
    "relation",
    "revisionOf",
    "tags",
    "date",
  ],
  resolutions: ["name", "title", "plan", "date"],
  authors: ["name", "title", "topic", "state", "folder", "session", "resume", "date"],
};

/** One line of a table: an issue (its note) or one of its plans or resolutions. */
export type TableRow = {
  id: string;
  issue: WorkTreeIssue;
  item: WorkItemView | null;
};

/** What a table groups by: the row's type, the issue's state, the plan's status, its author, or nothing. */
export type GroupBy = "type" | "state" | "status" | "author" | "none";
export const GROUP_OF: Record<WorkTable, GroupBy> = {
  check: "type",
  issues: "state",
  plans: "status",
  resolutions: "none",
  authors: "author",
};

/** A group: its value ("issue"/"plan", a state, a status, an author's username; "" without grouping). */
export type TableGroup = {
  id: string;
  by: GroupBy;
  value: string;
  rows: TableRow[];
};

export type TableSort = { column: TableColumn; desc: boolean };
export const DEFAULT_SORT: TableSort = { column: "name", desc: false };

/** A sort as the URL keeps it ("updated", "-updated"); one the table has no column for is the default. */
export function parseSort(raw: string, table: WorkTable): TableSort {
  const desc = raw.startsWith("-");
  const column = (desc ? raw.slice(1) : raw) as TableColumn;
  return COLUMNS_OF[table].includes(column) ? { column, desc } : DEFAULT_SORT;
}
export const formatSort = (s: TableSort): string =>
  s.column === DEFAULT_SORT.column && !s.desc
    ? ""
    : `${s.desc ? "-" : ""}${s.column}`;

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

/** What the row opens in the pane: its plan or resolution, or the issue's note. */
export const rowTarget = (row: TableRow): string =>
  row.item ? row.item.id : noteTarget(row.issue);

/** The row's name, as the vault's file: the issue's key, then "Plan N" or "Resolution N" for a row of it. */
export const rowName = (
  row: TableRow,
  labels: Pick<WorkLabels, "plan" | "resolution" | "assessment">
): string =>
  row.item
    ? `${row.issue.issueKey} ${itemLabel(row.item, labels)}`
    : row.issue.issueKey;

/** The issue's authors (by username, once each) and tags, over its rows. */
export const issueAuthors = (
  issue: WorkTreeIssue,
  labels: Pick<WorkLabels, "formerMember">
): string[] =>
  [...new Set(issue.items.map(i => authorOf(i, labels)))].sort(
    collator.compare
  );
/** The full names behind the issue's authors, in the same order (for a tooltip). */
export const issueAuthorNames = (
  issue: WorkTreeIssue,
  labels: Pick<WorkLabels, "formerMember">
): string[] =>
  issueAuthors(issue, labels).map(shown => {
    const i = issue.items.find(x => authorOf(x, labels) === shown);
    return (i && authorFullName(i)) ?? shown;
  });
export const issueTags = (issue: WorkTreeIssue): string[] =>
  [...new Set(issue.items.flatMap(i => i.tags))].sort();

/** Another row of the same issue by id (null: none, or one the caller can't see). */
export const rowOf = (
  issue: WorkTreeIssue,
  id: string | null
): WorkItemView | null =>
  id ? (issue.items.find(i => i.id === id) ?? null) : null;
/** An author as the tables show them: their username (else their name), a former member once the account is gone. */
export const authorOf = (
  item: Pick<WorkItemView, "authorId" | "authorName" | "authorUsername">,
  labels: Pick<WorkLabels, "formerMember">
): string =>
  item.authorId === null
    ? labels.formerMember
    : item.authorUsername || item.authorName || labels.formerMember;
/** The author's full name, for a tooltip (undefined: none, the account is gone). */
export const authorFullName = (
  item: Pick<WorkItemView, "authorId" | "authorName">
): string | undefined =>
  (item.authorId !== null && item.authorName) || undefined;

/** The value a column sorts by (raw: times as ms, states in their order), never the words shown. */
export function sortValue(
  row: TableRow,
  column: TableColumn,
  labels: WorkLabels
): string | number {
  const { issue, item } = row;
  switch (column) {
    case "name":
      return rowName(row, labels);
    case "title":
      return issue.title ?? "";
    case "verified":
      return item ? -1 : (issue.verifiedAt ?? -1);
    case "state":
      return item
        ? WORK_STATUSES.indexOf(item.status)
        : ISSUE_STATES.indexOf(issue.state) - ISSUE_STATES.length;
    case "trackerStatus":
      return item ? "" : (issue.trackerStatus ?? "");
    case "relation":
      return item?.relation ?? "";
    case "authors":
      return item
        ? authorOf(item, labels)
        : issueAuthors(issue, labels).join(", ");
    case "tags":
      return (item ? item.tags : issueTags(issue)).join(" ");
    case "topic":
      return item?.topic ?? "";
    case "author":
      return item ? authorOf(item, labels) : "";
    case "folder":
      return item ? folderLabel(item.folder) : "";
    case "session":
      return item?.session?.title ?? "";
    case "resume":
      return item?.session?.id ?? "";
    case "revisionOf": {
      const r = item ? rowOf(issue, item.revisionOf) : null;
      return r ? itemLabel(r, labels) : "";
    }
    case "plan": {
      const p = item ? rowOf(issue, item.planId) : null;
      return p ? itemLabel(p, labels) : "";
    }
    case "updated":
      return item ? item.updatedAt : issue.updatedAt;
    case "date":
      return item ? item.createdAt : issue.updatedAt;
  }
}

function compare(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}

/** The rows a table holds: the Base's filter, over every issue and row of the tree. */
export function tableRows(
  tree: Pick<WorkTreeView, "issues">,
  table: WorkTable
): TableRow[] {
  const issueRows = (keep: (i: WorkTreeIssue) => boolean) =>
    tree.issues
      .filter(keep)
      .map((issue): TableRow => ({ id: noteTarget(issue), issue, item: null }));
  const itemRows = (keep: (i: WorkItemView) => boolean) =>
    tree.issues.flatMap(issue =>
      issue.items
        .filter(keep)
        .map((item): TableRow => ({ id: item.id, issue, item }))
    );
  switch (table) {
    case "check":
      // Issues not resolved, or plans not classified or pending (the Base's filter).
      return [
        ...issueRows(i => i.state !== "resolved"),
        ...itemRows(
          i =>
            i.kind === "plan" &&
            (i.relation === "unclassified" || i.status === "pending")
        ),
      ];
    case "issues":
      return issueRows(() => true);
    case "plans":
    case "authors":
      return itemRows(i => i.kind === "plan");
    case "resolutions":
      return itemRows(i => i.kind === "resolution");
  }
}

/** The value a row is grouped under. */
function groupValue(row: TableRow, by: GroupBy, labels: WorkLabels): string {
  switch (by) {
    case "type":
      return row.item ? row.item.kind : "issue";
    case "state":
      return row.issue.state;
    case "status":
      return row.item?.status ?? "";
    case "author":
      return row.item ? authorOf(row.item, labels) : "";
    case "none":
      return "";
  }
}

/** Groups in ascending order: the issue type before the plan, states and statuses in their own order, authors by username (a former member last). */
function groupOrder(
  by: GroupBy,
  a: string,
  b: string,
  labels: WorkLabels
): number {
  const rank = (v: string): number =>
    by === "type"
      ? v === "issue"
        ? 0
        : 1
      : by === "state"
        ? ISSUE_STATES.indexOf(v as (typeof ISSUE_STATES)[number])
        : by === "status"
          ? WORK_STATUSES.indexOf(v as (typeof WORK_STATUSES)[number])
          : 0;
  if (by === "author")
    return (
      Number(a === labels.formerMember) - Number(b === labels.formerMember) ||
      collator.compare(a, b)
    );
  return rank(a) - rank(b);
}

/** A table: its rows by group (only groups with rows), each group sorted by the column chosen (ties: by name). */
export function workTable(
  tree: Pick<WorkTreeView, "issues">,
  table: WorkTable,
  sort: TableSort,
  labels: WorkLabels
): TableGroup[] {
  const by = GROUP_OF[table];
  const groups = new Map<string, TableRow[]>();
  for (const row of tableRows(tree, table)) {
    const value = groupValue(row, by, labels);
    const g = groups.get(value);
    if (g) g.push(row);
    else groups.set(value, [row]);
  }
  const order = (a: TableRow, b: TableRow) => {
    const c = compare(
      sortValue(a, sort.column, labels),
      sortValue(b, sort.column, labels)
    );
    return (
      (sort.desc ? -c : c) || compare(rowName(a, labels), rowName(b, labels))
    );
  };
  return [...groups.entries()]
    .sort(([a], [b]) => groupOrder(by, a, b, labels))
    .map(([value, rows]) => ({
      id: `${by}:${value}`,
      by,
      value,
      rows: [...rows].sort(order),
    }));
}
