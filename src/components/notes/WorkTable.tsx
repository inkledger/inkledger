import type { ReactNode } from "react";
import { BadgeCheck } from "lucide-react";
import type { ShownStatus, WorkItemView } from "@contracts/work";
import { Chip } from "@/components/app/Chip";
import { CopyButton } from "@/components/app/CopyButton";
import {
  SortableHead,
  Table,
  TableHeaderRow,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { dateFormat, t } from "@/i18n";
import { itemLabel, STATE_TONE } from "./workTreeModel";
import {
  authorFullName,
  authorOf,
  issueAuthorNames,
  issueAuthors,
  issueTags,
  rowName,
  rowOf,
  rowTarget,
  type TableColumn,
  type TableGroup,
  type TableRow as Row,
  type TableSort,
} from "./workTableModel";
import { workLabels } from "./workLabels";
import { FolderChip, StatusChip } from "./WorkContext";

const day = (ms: number) => dateFormat({ dateStyle: "medium" }).format(ms);

/** A link to a row of the issue (the plan a resolution implements, the plan a revision revises): opens it in the pane. */
function RowButton({
  item,
  open,
}: {
  item: WorkItemView;
  open: (target: string) => void;
}) {
  const labels = workLabels();
  return (
    <button
      type="button"
      onClick={() => open(item.id)}
      className="rounded text-primary-strong outline-clear hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {itemLabel(item, labels)}
    </button>
  );
}

/** The group's heading: the row type, the state or status, or the author. */
function groupLabel(group: TableGroup): string {
  switch (group.by) {
    case "type":
      return t(
        `pages.notes.work.tables.types.${group.value === "issue" ? "issue" : "plan"}`
      );
    case "state":
      return t(
        `pages.notes.work.states.${group.value as "none" | "inProgress" | "resolved" | "reopened"}`
      );
    case "status":
      return t(
        `pages.notes.work.statuses.${group.value as ShownStatus}`
      );
    default:
      return group.value;
  }
}

/**
 * Notes › Work's tables: the overview the vault's Obsidian Base had, one table per view with a group
 * heading row per group (one header, one scroller, the columns aligned across groups). The header
 * stays on top while the rows scroll, and the table scrolls sideways inside its own box. A row's
 * name opens it in the pane, as the tree's rows do.
 */
export function WorkTable({
  label,
  groups,
  columns,
  sort,
  setSort,
  selected,
  open,
  empty,
}: {
  label: string;
  groups: TableGroup[];
  columns: readonly TableColumn[];
  sort: TableSort;
  setSort: (sort: TableSort) => void;
  selected: string | null;
  open: (target: string) => void;
  empty: ReactNode;
}) {
  const labels = workLabels();
  if (!groups.length) return <>{empty}</>;
  const cell = (row: Row, column: TableColumn): ReactNode => {
    const { issue, item } = row;
    switch (column) {
      case "name": {
        const target = rowTarget(row);
        return (
          <button
            type="button"
            onClick={() => open(target)}
            aria-current={target === selected ? "true" : undefined}
            className="whitespace-nowrap rounded text-left font-medium text-primary-strong outline-clear hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {rowName(row, labels)}
          </button>
        );
      }
      case "title":
        return issue.title;
      case "verified":
        return !item && issue.verifiedAt !== null ? (
          <Chip
            tone="success"
            title={t("pages.notes.work.verifiedOn", {
              date: day(issue.verifiedAt),
            })}
          >
            <BadgeCheck aria-hidden className="h-3.5 w-3.5" />
            {t("pages.notes.work.verified")}
          </Chip>
        ) : null;
      case "state":
        return item ? (
          <StatusChip item={item} />
        ) : (
          <Chip variant="dot" tone={STATE_TONE[issue.state]}>
            {t(`pages.notes.work.states.${issue.state}`)}
          </Chip>
        );
      case "trackerStatus":
        return item ? null : issue.trackerStatus;
      case "relation":
        return item?.kind === "plan"
          ? t(`pages.notes.work.relations.${item.relation}`)
          : null;
      case "authors":
        return item ? (
          <span title={authorFullName(item)}>{authorOf(item, labels)}</span>
        ) : (
          <span title={issueAuthorNames(issue, labels).join(", ")}>
            {issueAuthors(issue, labels).join(", ")}
          </span>
        );
      case "tags": {
        const tags = item ? item.tags : issueTags(issue);
        return tags.length ? (
          <span className="flex flex-wrap gap-1">
            {tags.map(tag => (
              <Chip key={tag}>{tag}</Chip>
            ))}
          </span>
        ) : null;
      }
      case "topic":
        return item?.topic;
      case "author":
        return item ? (
          <span title={authorFullName(item)}>{authorOf(item, labels)}</span>
        ) : null;
      case "folder":
        return item ? <FolderChip folder={item.folder} /> : null;
      case "session":
        return item?.session?.title;
      case "resume":
        // The author's only (the server sends no one else's session).
        return item?.session?.id ? (
          <CopyButton
            text={`claude --resume ${item.session.id}`}
            label={t("pages.notes.work.tables.copyResume")}
          />
        ) : null;
      case "revisionOf": {
        const r = item ? rowOf(issue, item.revisionOf) : null;
        return r ? <RowButton item={r} open={open} /> : null;
      }
      case "plan": {
        const p = item ? rowOf(issue, item.planId) : null;
        return p ? <RowButton item={p} open={open} /> : null;
      }
      case "updated":
        return day(item ? item.updatedAt : issue.updatedAt);
      case "date":
        return day(item ? item.createdAt : issue.updatedAt);
    }
  };
  // Wide columns get room to read; the rest keep to their content.
  const wide: Partial<Record<TableColumn, string>> = {
    title: "min-w-56",
    topic: "min-w-56",
    session: "min-w-40",
  };
  return (
    <Table
      aria-label={label}
      // Its own scroller both ways: sideways for the columns, down for the rows under a header that stays.
      // It fills its pane edge to edge, with no padding around to take the shadow room back from: with the
      // room's negative margins its scrollbars would stand past the pane's edges, cut off.
      containerClassName="!m-0 !p-0 max-h-[70dvh] overflow-auto overscroll-x-contain lg:max-h-none lg:min-h-0 lg:flex-1"
      className="w-max min-w-full"
    >
      <thead>
        <TableHeaderRow>
          {columns.map(column => (
            <SortableHead
              key={column}
              sort={
                sort.column === column
                  ? sort.desc
                    ? "descending"
                    : "ascending"
                  : "none"
              }
              onSort={() =>
                setSort({
                  column,
                  desc: sort.column === column ? !sort.desc : false,
                })
              }
              className="sticky top-0 z-10 whitespace-nowrap border-b bg-card px-3 pb-2 pt-3"
            >
              {t(`pages.notes.work.tables.columns.${column}`)}
            </SortableHead>
          ))}
        </TableHeaderRow>
      </thead>
      {groups.map(group => (
        <tbody key={group.id}>
          {group.by !== "none" && (
            <tr>
              <th
                scope="rowgroup"
                colSpan={columns.length}
                // An author's group: their full name on hover (the heading shows the username).
                title={
                  group.by === "author" && group.rows[0]?.item
                    ? authorFullName(group.rows[0].item)
                    : undefined
                }
                className="bg-muted/50 px-3 py-1.5 text-left text-caption font-medium text-muted-foreground"
              >
                {groupLabel(group)}{" "}
                <span className="tabular-nums">({group.rows.length})</span>
              </th>
            </tr>
          )}
          {group.rows.map(row => (
            <TableRow
              key={row.id}
              className={cn(
                "align-top",
                rowTarget(row) === selected && "bg-primary-soft/40"
              )}
            >
              {columns.map(column => (
                <td key={column} className={cn("px-3 py-2", wide[column])}>
                  {cell(row, column)}
                </td>
              ))}
            </TableRow>
          ))}
        </tbody>
      ))}
    </Table>
  );
}
