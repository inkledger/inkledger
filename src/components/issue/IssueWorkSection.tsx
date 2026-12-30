import { Link } from "react-router";
import { Info, MessageCircleQuestion } from "lucide-react";
import { shownStatus, type WorkItemView } from "@contracts/work";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { LazySection } from "@/components/issue/LazySection";
import { Chip } from "@/components/app/Chip";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { mergedText, workLabels } from "@/components/notes/workLabels";
import { byAuthor, itemLabel, latestPlan, STATE_TONE } from "@/components/notes/workTreeModel";
import { useAuth } from "@/hooks/useAuth";
import { FolderChip, StatusChip } from "@/components/notes/WorkContext";

// Every issue state and the plain tree: the row linked is in the list whatever the issue's work state.
const workPath = (item: Pick<WorkItemView, "id">) => `/notes/work?view=all&state=all&sel=${encodeURIComponent(item.id)}`;

/**
 * The issue's Work (docs/work/issue-work.md): where its plans and resolutions stand, how many
 * questions are open (a link to Notes › Work's Open questions), the latest plan in brief with who wrote
 * it, and every person's rows under their name (the reader's own first): nobody's plan stands for
 * another's. Each is a link to Notes › Work, where it reads in full. Draws nothing (no title, no
 * room kept) while the issue has none the caller sees.
 */
export function IssueWorkSection({ issueKey, connectionId, lazy = false }: { issueKey: string; connectionId: number; lazy?: boolean }) {
  const work = trpc.work.issue.useQuery({ issueKey, connectionId }, { retry: false }).data;
  const me = useAuth().user?.id ?? null;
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
              {t("pages.notes.work.latest", { label: itemLabel(latest, labels), author: latest.authorName ?? t("pages.notes.work.formerMember") })}
            </p>
            <p className="text-body-sm [overflow-wrap:anywhere]">{latest.summary || latest.topic || t(`pages.notes.work.statuses.${shownStatus(latest)}`)}</p>
          </div>
        )}
        {byAuthor(work.items, me).map(group => {
          const name = group.name ?? t("pages.notes.work.formerMember");
          return (
            <section key={group.authorId ?? "none"} aria-label={t("pages.notes.work.workOf", { name })} className="grid gap-1">
              <h4 className="text-caption font-medium text-muted-foreground [overflow-wrap:anywhere]">{name}</h4>
              <ul className="grid gap-1">
                {group.items.map(row => {
                  const label = itemLabel(row, labels);
                  const merged = mergedText(row);
                  return (
                    <li key={row.id} className="grid min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <Link
                          to={workPath(row)}
                          aria-label={t("pages.notes.work.openItem", { label })}
                          className="inline-flex min-h-target items-center text-body-sm text-primary-strong underline-offset-4 hover:underline"
                        >
                          {label}
                        </Link>
                        <StatusChip item={row} />
                        <FolderChip folder={row.folder} />
                      </span>
                      {merged && <span className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{merged}</span>}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </PanelSection>
    </LazySection>
  );
}
