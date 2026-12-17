import { Link } from "react-router";
import { Info, MessageCircleQuestion } from "lucide-react";
import type { WorkItemView } from "@contracts/work";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { LazySection } from "@/components/issue/LazySection";
import { Chip } from "@/components/app/Chip";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { workLabels } from "@/components/notes/workLabels";
import { itemLabel, latestPlan, STATE_TONE, STATUS_TONE } from "@/components/notes/workTreeModel";
import { FolderChip } from "@/components/notes/WorkContext";

// Every issue state and the plain tree: the row linked is in the list whatever the issue's work state.
const workPath = (item: Pick<WorkItemView, "id">) => `/notes/work?view=all&state=all&sel=${encodeURIComponent(item.id)}`;

/**
 * The issue's Work (docs/work/issue-work.md): where its plans and resolutions stand, how many
 * questions are open (a link to Notes › Work's Open questions), the latest plan in brief, and each
 * one a link to Notes › Work, where it reads in full. Draws nothing (no title, no
 * room kept) while the issue has none the caller sees.
 */
export function IssueWorkSection({ issueKey, connectionId, lazy = false }: { issueKey: string; connectionId: number; lazy?: boolean }) {
  const work = trpc.work.issue.useQuery({ issueKey, connectionId }, { retry: false }).data;
  if (!work || work.items.length === 0) return null;
  const labels = workLabels();
  const latest = latestPlan(work.items);
  const plans = work.items.filter(i => i.kind === "plan").length;
  const rows = [...work.items].sort((a, b) => (a.kind === b.kind ? a.number - b.number : a.kind === "plan" ? -1 : 1));
  const first = latest ?? rows[0];
  const openQuestions = work.items.reduce((n, i) => n + i.openQuestions, 0);
  const asking = rows.find(i => i.openQuestions > 0);
  return (
    <LazySection lazy={lazy}>
    <PanelSection
      title={t("pages.notes.work.section")}
      className="border-b"
      actions={
        <Button asChild variant="outline" size="sm">
          <Link to={workPath(first)}>{t("pages.notes.work.openInNotes")}</Link>
        </Button>
      }
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Chip variant="dot" tone={STATE_TONE[work.state]}>
            {t(`pages.notes.work.states.${work.state}`)}
          </Chip>
          {work.info.verifiedAt !== null && <Chip tone="success">{t("pages.notes.work.verified")}</Chip>}
          <span className="text-caption text-muted-foreground">
            {t("pages.notes.work.plans", { count: plans })} · {t("pages.notes.work.resolutions", { count: work.items.length - plans })}
          </span>
          {asking && (
            // To Notes › Work's Open questions view, the first row asking shown beside it.
            <Link
              to={`/notes/work?view=questions&state=all&sel=${encodeURIComponent(asking.id)}`}
              className="inline-flex min-h-target items-center gap-1 text-body-sm text-primary-strong underline-offset-4 hover:underline"
            >
              <MessageCircleQuestion aria-hidden className="h-4 w-4 text-warning" />
              {t("pages.notes.work.openCount", { count: openQuestions })}
            </Link>
          )}
        </div>
        {latest && (
          <div {...surface("card")} className="grid gap-1 rounded-lg border border-info/40 bg-info-soft px-3 py-2">
            <p className="flex items-start gap-1.5 text-overline text-info">
              <Info aria-hidden className="icon-first-line h-3.5 w-3.5 shrink-0" />
              {t("pages.notes.work.latest", { label: itemLabel(latest, labels) })}
            </p>
            <p className="text-body-sm [overflow-wrap:anywhere]">{latest.summary || latest.topic || t(`pages.notes.work.statuses.${latest.status}`)}</p>
          </div>
        )}
        <ul className="grid gap-1">
          {rows.map(row => {
            const label = itemLabel(row, labels);
            return (
              <li key={row.id} className="flex flex-wrap items-center gap-2">
                <Link
                  to={workPath(row)}
                  aria-label={t("pages.notes.work.openItem", { label })}
                  className="inline-flex min-h-target items-center text-body-sm text-primary-strong underline-offset-4 hover:underline"
                >
                  {label}
                </Link>
                <Chip variant="dot" tone={STATUS_TONE[row.status]}>
                  {t(`pages.notes.work.statuses.${row.status}`)}
                </Chip>
                <span className="text-caption text-muted-foreground">{row.authorName ?? t("pages.notes.work.formerMember")}</span>
                <FolderChip folder={row.folder} />
              </li>
            );
          })}
        </ul>
      </div>
    </PanelSection>
    </LazySection>
  );
}
