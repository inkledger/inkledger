import { Link } from "react-router";
import { ExternalLink, FolderGit2 } from "lucide-react";
import type { WorkFolder, WorkItemView, WorkTreeIssue } from "@contracts/work";
import { safeExternalUrl } from "@contracts/links";
import { Chip } from "@/components/app/Chip";
import { issuePath } from "@/lib/issues";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { folderLabel, STATUS_TONE } from "./workTreeModel";


/** Where a plan was written (docs/work/issue-links-and-plan-context.md): its folder, read with the row; nothing when unknown to the caller. */
export function FolderChip({ folder, className }: { folder: WorkFolder | null | undefined; className?: string }) {
  const label = folderLabel(folder);
  if (!label) return null;
  return (
    <Chip className={cn("max-w-full", className)} title={folder?.repo ?? undefined}>
      <FolderGit2 aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span className="sr-only">{t("pages.notes.work.folder")}: </span>
      <span className="min-w-0 truncate">{label}</span>
    </Chip>
  );
}

/**
 * Where a plan or resolution stands: its status, or for a plan a resolved one brought in, by which
 * ("Covered by plan 3"; without the number when the reader doesn't see that plan).
 */
export function StatusChip({ item }: { item: Pick<WorkItemView, "status" | "covered" | "coveredBy"> }) {
  if (item.covered && item.status !== "superseded")
    return (
      <Chip variant="dot" tone="success">
        {item.coveredBy ? t("pages.notes.work.coveredBy", { n: item.coveredBy.number }) : t("pages.notes.work.covered")}
      </Chip>
    );
  return (
    <Chip variant="dot" tone={STATUS_TONE[item.status]}>
      {t(`pages.notes.work.statuses.${item.status}`)}
    </Chip>
  );
}

const linkClass = "rounded-sm font-medium text-primary-strong underline-offset-4 outline-clear hover:underline focus-visible:ring-2 focus-visible:ring-ring";

/** The issue's key: a link to its page when the caller holds it, its plain key else. */
export function IssueKeyLink({ issue, className }: { issue: Pick<WorkTreeIssue, "issueKey" | "connectionId">; className?: string }) {
  if (issue.connectionId === null) return <span className={cn("font-medium", className)}>{issue.issueKey}</span>;
  return (
    // A target a finger and a pointer reach, however small its text (an overline heading).
    <Link to={issuePath({ key: issue.issueKey, connectionId: issue.connectionId })} className={cn("inline-flex min-h-target items-center", linkClass, className)}>
      {issue.issueKey}
    </Link>
  );
}

/** The issue's page on its tracker, when the caller's catalogue has one. */
export function TrackerLink({ url, className }: { url: string | null; className?: string }) {
  const href = safeExternalUrl(url ?? "")?.href;
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noreferrer" className={cn("inline-flex min-h-target items-center gap-1 text-body-sm", linkClass, className)}>
      <ExternalLink aria-hidden className="h-3.5 w-3.5 shrink-0" />
      {t("pages.notes.work.openOnTracker")}
    </a>
  );
}
