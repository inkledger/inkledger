import { Link } from "react-router";
import { ProjectAvatar } from "@/components/app/ProjectAvatar";
import { projectOf } from "@/lib/projectColors";
import { issuePath } from "@/lib/issues";

/**
 * An issue's row head in a grid of issues × days (the Timesheet's week grid, the Reports' matrix): its
 * project, its link (the row's first cell in the grid's one Tab stop) and a second line under it.
 */
export function GridIssueLabel({ issue, title, sub, cell, tabIndex, onFocus }: {
  issue: { key: string; connectionId?: number | null; remoteId?: string | null };
  title: string;
  sub?: string;
  cell: string;
  tabIndex: number;
  onFocus: () => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ProjectAvatar project={projectOf(issue.key)} size="xs" />
      <span className="grid min-w-0">
        <Link data-cell={cell} tabIndex={tabIndex} onFocus={onFocus} to={issuePath({ key: issue.key, connectionId: issue.connectionId, remoteId: issue.remoteId })} className="truncate font-medium underline-offset-4 hover:underline focus-visible:rounded focus-visible:outline-clear focus-visible:ring-2 focus-visible:ring-ring">
          {title}
        </Link>
        {sub && <span className="truncate text-caption text-muted-foreground">{sub}</span>}
      </span>
    </span>
  );
}
