import { useState } from "react";
import { Link } from "react-router";
import { Bot, Download } from "lucide-react";
import { AGENT_BUCKETS } from "@contracts/agentActivity";
import { formatDuration } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { downloadCsv } from "@/lib/csv";
import { issuePath } from "@/lib/issues";
import { PanelSection } from "@/components/app/Panel";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BucketList, SplitBar, SplitHeadline, SplitSummary } from "@/components/agentActivity/SplitBar";
import { t } from "@/i18n";

const ME = "me";

/**
 * Reports › Claude Code (docs/work/agent-activity.md): how the time Claude Code tracked in the period split
 * between the user and Claude, in all (an instant counted once) and per issue; a teammate's too, when they
 * granted it and still share a team (checked by the server).
 */
export function ClaudeSplitReport({ from, to }: { from: string; to: string }) {
  const [whose, setWhose] = useState(ME);
  const shared = trpc.agentActivity.sharedWithMe.useQuery(undefined, { staleTime: 60_000 });
  const own = trpc.agentActivity.settings.useQuery(undefined, { staleTime: 60_000 });
  // A teammate no longer sharing it: back to me.
  const owner = whose !== ME && shared.data?.some((p) => String(p.id) === whose) ? Number(whose) : undefined;
  const report = trpc.agentActivity.report.useQuery({ from, to, ...(owner ? { userId: owner } : {}) }, { retry: false });
  const data = report.data;
  const people = shared.data ?? [];

  const exportCsv = () => {
    if (!data) return;
    const minutes = (s: number) => Math.round(s / 60);
    downloadCsv(
      `claude-code-${from}-${to}.csv`,
      [t("pages.reports.csvIssue"), t("pages.reports.csvSummary"), ...AGENT_BUCKETS.map((k) => t(`ui.agentSplit.buckets.${k}`))],
      data.rows.map((r) => [r.issueKey, r.summary, ...AGENT_BUCKETS.map((k) => minutes(r.buckets[k]))]),
    );
  };

  const picker =
    people.length > 0 ? (
      <Select value={owner ? whose : ME} onValueChange={setWhose}>
        <SelectTrigger className="w-48" aria-label={t("pages.reports.claude.whose")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ME}>{t("pages.reports.claude.me")}</SelectItem>
          {people.map((p) => (
            <SelectItem key={p.id} value={String(p.id)}>
              {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;

  const empty = data && AGENT_BUCKETS.every((k) => data.total[k] === 0);

  return (
    <PanelSection
      title={t("pages.reports.claude.title")}
      busy={report.isFetching && !!data}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {picker}
          <Button variant="outline" size="sm" onClick={exportCsv} disabled={!data || empty}>
            <Download />
            {t("pages.reports.exportCsv")}
          </Button>
        </div>
      }
    >
      {report.isError ? (
        <ErrorState message={errorText(report.error)} onRetry={() => void report.refetch()} />
      ) : !data ? (
        <div className="grid gap-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10" />
          ))}
        </div>
      ) : empty ? (
        <EmptyState icon={Bot} title={t("pages.reports.claude.empty")} message={!owner && own.data && !own.data.on ? t("pages.reports.claude.off") : undefined} />
      ) : (
        <div className="region grid gap-5">
          <div className="grid max-w-prose gap-3">
            <SplitSummary buckets={data.total} />
            <p className="text-caption text-muted-foreground">{t("pages.reports.claude.totalHint")}</p>
            <BucketList buckets={data.total} />
          </div>
          <ul aria-label={t("pages.reports.claude.issue")} className="grid divide-y">
            {data.rows.map((r) => {
              const all = AGENT_BUCKETS.reduce((n, k) => n + r.buckets[k], 0);
              return (
                <li key={`${r.connectionId}|${r.issueKey}`} className="grid min-w-0 gap-1.5 py-2.5 @m:grid-cols-[minmax(0,1fr)_minmax(0,14rem)] @m:items-center @m:gap-4">
                  <div className="flex min-w-0 items-baseline gap-2 text-body-sm">
                    {owner ? (
                      <span className="shrink-0 font-medium">{r.issueKey}</span>
                    ) : (
                      <Link to={issuePath({ key: r.issueKey, connectionId: r.connectionId })} className="shrink-0 font-medium text-primary-strong underline-offset-4 hover:underline">
                        {r.issueKey}
                      </Link>
                    )}
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.summary}</span>
                    <span className="tabular shrink-0">{formatDuration(all)}</span>
                  </div>
                  <div className="grid min-w-0 gap-1">
                    <SplitBar buckets={r.buckets} />
                    <SplitHeadline buckets={r.buckets} className="text-caption text-muted-foreground" />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </PanelSection>
  );
}
