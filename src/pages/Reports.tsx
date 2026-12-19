import { Toolbar } from "@/components/app/Toolbar";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { REPORT_MAX_DAYS } from "@contracts/types";
import { flowControlProps } from "@/lib/workspace/instrumentation";
import { errorText } from "@/lib/errorText";
import { keepPreviousData } from "@tanstack/react-query";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { ViewScope } from "@/components/ViewScope";
import { useMemo } from "react";
import { useToday } from "@/hooks/useToday";
import { Briefcase, Download, FolderKanban, ListChecks } from "lucide-react";
import { CalendarDays, CalendarRange } from "@/components/app/icons";
import { trpc } from "@/lib/trpc";
import { addDays, dayKey, formatDuration, formatDurationLong, parseDayKey, hoursDecimal } from "@contracts/time";
import { downloadCsv } from "@/lib/csv";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelSection } from "@/components/app/Panel";
import { EstimateAccuracy } from "@/components/reports/EstimateAccuracy";
import { ForecastSections } from "@/components/reports/ForecastSections";
import { ClaudeSplitReport } from "@/components/reports/ClaudeSplitReport";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PeriodBars, type DayStack } from "@/components/dashboard/PeriodBars";
import { StatStrip, type StatItem } from "@/components/app/StatStrip";
import { Tabs, TabPanel } from "@/components/ui/tabs";
import { ReportRows } from "@/components/reports/ReportRows";
import { ReportDays } from "@/components/reports/ReportDays";
import { PeriodPicker } from "@/components/reports/PeriodPicker";
import { DataLegend } from "@/components/reports/DataLegend";
import { typeSeries } from "@/components/reports/typeSeries";
import { useHighContrast } from "@/hooks/useHighContrast";
import { seriesSlots } from "@/lib/dataColors";
import {
  activePreset,
  presetRange,
  rowLabel,
  splitLabel,
  type GroupBy,
  type PresetId,
  type ReportRow,
} from "@/lib/reportLabel";
import { useWorkSchedule } from "@/hooks/useWorkSchedule";
import { useUrlFields } from "@/hooks/useUrlState";
import { flag, oneOf, text, type Fields } from "@/lib/urlCodecs";
import { t } from "@/i18n";

/** Detail views: a grouping, or the day-by-day breakdown by issue. */
type View = GroupBy | "days";

const groupOptions = (): {
  value: View;
  label: string;
  icon: typeof CalendarDays;
  control: ReturnType<typeof flowControlProps>;
}[] => [
  { value: "day", label: t("pages.reports.groupDay"), icon: CalendarDays, control: flowControlProps("reports.groupBy.day") },
  { value: "issue", label: t("pages.reports.groupIssue"), icon: ListChecks, control: flowControlProps("reports.groupBy.issue") },
  { value: "project", label: t("pages.reports.groupProject"), icon: FolderKanban, control: flowControlProps("reports.groupBy.project") },
  { value: "client", label: t("pages.reports.groupClient"), icon: Briefcase, control: flowControlProps("reports.groupBy.client") },
  { value: "days", label: t("pages.reports.groupDays"), icon: CalendarRange, control: flowControlProps("reports.groupBy.days") },
];


type Tab = "period" | "accuracy" | "forecast" | "claude";

/** One series (one type, or none): the plain chart colour, as every one-measure chart. */
const CHART_COLOR = () => ({ fill: "bg-chart-focus", soft: "", solid: "", stroke: "" });

export default function Reports() {
  const now = useToday();
  // Period and grouping live in the URL (Back from an issue finds them).
  const fields = useMemo(
    (): Fields<{ from: string; to: string; groupBy: View; all: boolean; search: string; tab: Tab }> => ({
      // D9: the device's bucket, unless All is on; a search on the worklogs' issues.
      all: { key: "all", fallback: false, codec: flag },
      search: { key: "q", fallback: "", codec: text },
      // This month, the very range its preset picks (so the picker names it).
      from: { key: "from", fallback: dayKey(presetRange("month", now).from), codec: text },
      to: { key: "to", fallback: dayKey(presetRange("month", now).to), codec: text },
      // By issue first: the days are the trend's own bars above.
      groupBy: { key: "group", fallback: "issue", codec: oneOf(["day", "issue", "project", "client", "days"] as const) },
      // Period, accuracy or forecast: one at a time, in the URL (Back and scroll restoration find it).
      tab: { key: "tab", fallback: "period", codec: oneOf(["period", "accuracy", "forecast", "claude"] as const) },
    }),
    [now]
  );
  const [shown, setShown] = useUrlFields(fields);
  const { from, to, groupBy } = shown;
  const search = useDebouncedValue(shown.search.trim(), 300);
  const scope = { scope: shown.all ? ("all" as const) : ("bucket" as const), ...(search ? { search } : {}) };
  const setFrom = (v: string) => setShown({ from: v });
  const setTo = (v: string) => setShown({ to: v });
  const setGroupBy = (v: View) => setShown({ groupBy: v });
  const forecastAvailable = trpc.forecast.available.useQuery(undefined, { staleTime: 60_000, retry: false }).data?.available === true;
  // A forecast asked for where the service is gone: the period instead.
  // Claude Code: for whoever measures their split (or did), or sees a teammate's.
  const claudeOwn = trpc.agentActivity.settings.useQuery(undefined, { staleTime: 60_000, retry: false }).data;
  const claudeOn = claudeOwn?.on === true || claudeOwn?.measured === true;
  const claudeShared = (trpc.agentActivity.sharedWithMe.useQuery(undefined, { staleTime: 60_000, retry: false }).data?.length ?? 0) > 0;
  const claudeAvailable = claudeOn || claudeShared;
  const tab: Tab = (shown.tab === "forecast" && !forecastAvailable) || (shown.tab === "claude" && !claudeAvailable) ? "period" : shown.tab;
  const setTab = (v: Tab) => setShown({ tab: v });

  const fromDate = parseDayKey(from);
  const toDate = parseDayKey(to);
  const rangeOrdered = fromDate !== null && toDate !== null && from <= to;
  // Same cap as the server (reports.generate): a leap year.
  const rangeTooLong =
    rangeOrdered && addDays(fromDate, REPORT_MAX_DAYS) <= toDate;
  const rangeValid = rangeOrdered && !rangeTooLong;
  const enabled = { enabled: rangeValid, placeholderData: keepPreviousData };
  // One query per grouping: the selected one feeds the table, "day" the
  // chart, and the row counts of the others give issues / projects.
  const byDay = trpc.reports.generate.useQuery(
    { from, to, groupBy: "day", ...scope },
    enabled
  );
  const byIssue = trpc.reports.generate.useQuery(
    { from, to, groupBy: "issue", ...scope },
    enabled
  );
  const byProject = trpc.reports.generate.useQuery(
    { from, to, groupBy: "project", ...scope },
    enabled
  );
  const byClient = trpc.reports.generate.useQuery(
    { from, to, groupBy: "client", ...scope },
    { ...enabled, enabled: enabled.enabled && groupBy === "client" }
  );
  // The trend's bars by issue type.
  const byType = trpc.reports.types.useQuery({ from, to, ...scope }, enabled);
  const daily = trpc.reports.daily.useQuery(
    { from, to, ...scope },
    { enabled: rangeValid && groupBy === "days" }
  );
  // The days view totals by issue, like the issue grouping.
  const report =
    groupBy === "day" ? byDay : groupBy === "project" ? byProject : groupBy === "client" ? byClient : byIssue;
  const { targetFor } = useWorkSchedule();

  const applyPreset = (id: PresetId) => {
    const r = presetRange(id, now);
    setShown({ from: dayKey(r.from), to: dayKey(r.to) });
  };

  const days = useMemo(() => {
    const list: Date[] = [];
    const a = parseDayKey(from);
    const b = parseDayKey(to);
    // Only a range the page shows: a far-off year typed would build centuries of days first.
    if (rangeValid && a && b) {
      for (let d = a; d <= b; d = addDays(d, 1)) list.push(d);
    }
    return list;
  }, [from, to, rangeValid]);

  // High contrast draws fewer series (its band holds three tones at 3:1): the rest are Other there.
  const highContrast = useHighContrast();
  const types = useMemo(() => typeSeries(byType.data?.types ?? [], seriesSlots(highContrast)), [byType.data, highContrast]);
  const stacks: DayStack[] = useMemo(() => {
    const byKey = new Map((byType.data?.days ?? []).map(d => [d.day, d]));
    return days.map(day => {
      const d = byKey.get(dayKey(day));
      const parts = new Map<string, number>();
      for (const p of d?.parts ?? []) parts.set(types.keyOf(p.type), (parts.get(types.keyOf(p.type)) ?? 0) + p.seconds);
      // The bar is the hours worked (parallel work once); its types share it in proportion.
      return { day, parts: [...parts].map(([project, seconds]) => ({ project, seconds })), worked: d?.seconds ?? 0 };
    });
  }, [days, byType.data, types]);

  const data = report.data;
  const workedDays = (byDay.data?.rows ?? []).filter(r => r.seconds > 0).length;
  // Same definition as the Timesheet: average over the days actually worked.
  const perWorkingDay =
    data && workedDays > 0 ? data.totalSeconds / workedDays : 0;

  const hours = hoursDecimal;

  // What the export writes must be there: the days themselves for "Days" (not the issues' totals),
  // and the asked range's own (not the previous range's rows, kept on screen while it loads or stays invalid).
  const exportable =
    rangeValid &&
    (groupBy === "days"
      ? !!daily.data && !daily.isPlaceholderData && daily.data.days.some(d => d.issues.length > 0)
      : !!data && !report.isPlaceholderData && data.rows.length > 0);

  const exportDaysCsv = () => {
    if (!daily.data) return;
    const line = (day: string, r: ReportRow) => [
      day,
      r.key,
      splitLabel(r.label).tail ?? "",
      hours(r.seconds),
      Math.round(r.seconds / 60),
      r.entries,
      // New columns go last (T11): older sheets keep reading the first ones.
      r.tracker ?? "",
      r.container ?? "",
    ];
    downloadCsv(
      `report-days-${from}-${to}.csv`,
      [
        t("pages.reports.csvDay"),
        t("pages.reports.csvIssue"),
        t("pages.reports.csvSummary"),
        t("pages.reports.csvHours"),
        t("pages.reports.csvMinutes"),
        t("pages.reports.csvEntries"),
        t("pages.reports.csvTracker"),
        t("pages.reports.csvContainer"),
      ],
      [
        ...daily.data.days.flatMap(d => d.issues.map(r => line(d.day, r))),
        ...daily.data.issues.map(r => line(t("pages.reports.csvRangeTotal"), r)),
      ]
    );
  };

  const exportCsv = () => {
    if (!exportable) return;
    if (groupBy === "days") return exportDaysCsv();
    if (!data) return;
    downloadCsv(
      `report-${from}-${to}.csv`,
      [
        t("pages.reports.csvGroup"),
        t("pages.reports.csvHours"),
        t("pages.reports.csvMinutes"),
        t("pages.reports.csvEntries"),
        ...(groupBy === "issue" ? [t("pages.reports.csvTracker"), t("pages.reports.csvContainer")] : []),
      ],
      data.rows.map((r: ReportRow) => [
        // Days as ISO dates: sortable, and unambiguous across years.
        groupBy === "day" ? r.key : rowLabel(groupBy, r),
        hours(r.seconds),
        Math.round(r.seconds / 60),
        r.entries,
        ...(groupBy === "issue" ? [r.tracker ?? "", r.container ?? ""] : []),
      ])
    );
  };

  const preset = activePreset(from, to, now);

  const pageHeader = (
    <PageHeader
      sticky
      title={t("pages.reports.title")}
      description={t("pages.reports.description")}
      actions={
        // The period stays in sight; the export folds behind ⋯ in a narrow header (docs/design-system.md §7.1).
        <Toolbar
          label={t("pages.reports.title")}
          foldBelow="m"
          groups={[
            [{ key: "period", node: <PeriodPicker from={from} to={to} preset={preset} valid={rangeValid} onPreset={applyPreset} onFrom={setFrom} onTo={setTo} /> }],
            [
              {
                key: "export",
                node: (
                  <Button variant="outline" onClick={exportCsv} disabled={!exportable} {...flowControlProps("reports.export")}>
                    <Download className="h-4 w-4" />
                    {t("pages.reports.exportCsv")}
                  </Button>
                ),
                menu: (
                  <DropdownMenuItem disabled={!exportable} onSelect={exportCsv} {...flowControlProps("reports.export")}>
                    <Download className="h-4 w-4" />
                    {t("pages.reports.exportCsv")}
                  </DropdownMenuItem>
                ),
              },
            ],
          ]}
        />
      }
    />
  );
  const header = (
    <>
      {pageHeader}
      <ViewScope
        all={shown.all}
        onAll={all => setShown({ all })}
        search={shown.search}
        onSearch={s => setShown({ search: s })}
        unsupported={byDay.data?.query.unsupported}
      />
    </>
  );

  const failed = report.error ?? byDay.error ?? byType.error ?? (groupBy === "days" ? daily.error : null);
  const loading =
    report.isPending || byDay.isPending || byType.isPending || (groupBy === "days" && daily.isPending);

  const empty = !loading && data?.rows.length === 0;
  const stats: StatItem[] = !data
    ? []
    : [
        { label: t("pages.reports.total"), value: formatDuration(data.totalSeconds), lead: true },
        { label: t("pages.reports.entries"), value: String(data.totalEntries) },
        // No day worked: no average (as Total says "—"), not "0 min".
        { label: t("pages.reports.avgPerDay"), value: workedDays > 0 ? formatDurationLong(perWorkingDay) : "—" },
        { label: t("pages.reports.daysWorked"), value: String(workedDays) },
        countStat(t("pages.reports.issues"), byIssue),
        countStat(t("pages.reports.projects"), byProject),
      ];
  // Parallel work: the entries add up to more than the hours worked.
  const parallel = data && data.loggedSeconds > data.totalSeconds ? data.loggedSeconds - data.totalSeconds : 0;

  return (
    <>
      {header}
      <div className="px-5 pt-3 md:px-6">
        <Tabs
          idBase="reports"
          label={t("pages.reports.tabsLabel")}
          value={tab}
          onChange={setTab}
          items={[
            { value: "period", label: t("pages.reports.tabPeriod"), control: flowControlProps("reports.tab.period") },
            { value: "accuracy", label: t("pages.reports.accuracy.title"), control: flowControlProps("reports.tab.accuracy") },
            ...(forecastAvailable ? [{ value: "forecast" as const, label: t("pages.reports.forecast.title"), control: flowControlProps("reports.tab.forecast") }] : []),
            ...(claudeAvailable ? [{ value: "claude" as const, label: t("pages.reports.claude.tab"), control: flowControlProps("reports.tab.claude") }] : []),
          ]}
        />
      </div>
      <TabPanel idBase="reports" value="period" current={tab}>
        {/* Only the period's own tab: Accuracy and Forecast don't depend on it. */}
        {!rangeValid ? (
          <PanelSection>
            <p role="alert" className="text-body-sm text-danger">
              {rangeTooLong
                ? t("pages.reports.rangeTooLong", { max: REPORT_MAX_DAYS })
                : t("pages.reports.rangeInvalid")}
            </p>
          </PanelSection>
        ) : failed ? (
          <PanelSection>
            <ErrorState
              message={errorText(failed)}
              onRetry={() => {
                void report.refetch();
                void byDay.refetch();
                void byType.refetch();
                if (groupBy === "days") void daily.refetch();
              }}
            />
          </PanelSection>
        ) : empty ? (
          <PanelSection>
            <EmptyState art="chart" title={t("pages.reports.emptyTitle")} message={t("pages.reports.emptyMessage")} />
          </PanelSection>
        ) : (
          <>
            {loading || !data ? (
              <div className="border-b px-5 py-3 md:px-6"><Skeleton className="h-12 rounded-lg" /></div>
            ) : (
              <StatStrip
                anchorId="reports.stats"
                label={t("pages.reports.period")}
                items={parallel > 0 ? [...stats.slice(0, 5), { label: t("pages.reports.parallel"), value: formatDuration(parallel) }] : stats}
              />
            )}
            <PanelSection title={t("pages.reports.trend")} anchorId="reports.trend" className="border-b">
              {loading ? (
                <Skeleton className="h-52 rounded-xl" />
              ) : (
                <div className="grid gap-3">
                  <PeriodBars
                    stacks={stacks}
                    colorOf={types.split ? types.barColour : CHART_COLOR}
                    order={types.order}
                    nameOf={types.nameOf}
                    partsLabel={t("pages.reports.typesColumn")}
                    tooltips
                    targetFor={targetFor}
                    dense={days.length > 10}
                  />
                  {types.split && <DataLegend items={types.legend} label={t("pages.reports.typesLegend")} className="px-2" />}
                </div>
              )}
            </PanelSection>
            <PanelSection
              title={t("pages.reports.detail")}
              anchorId="reports.detail"
              actions={<SegmentedControl label={t("pages.reports.groupBy")} value={groupBy} onChange={setGroupBy} options={groupOptions()} />}
            >
              {loading || !data || (groupBy === "days" && !daily.data) ? (
                <div className="grid gap-2">
                  {[0, 1, 2, 3].map(i => (
                    <Skeleton key={i} className="h-10" />
                  ))}
                </div>
              ) : groupBy === "days" ? (
                <ReportDays days={daily.data?.days ?? []} issues={daily.data?.issues ?? []} targetFor={targetFor} />
              ) : (
                <ReportRows key={groupBy} rows={data.rows} groupBy={groupBy} />
              )}
            </PanelSection>
          </>
        )}
      </TabPanel>
      <TabPanel idBase="reports" value="accuracy" current={tab}>
        <PanelSection title={t("pages.reports.accuracy.title")} anchorId="reports.accuracy">
          {/* Its own window, said: the period and the search above do not apply here. */}
          <p className="-mt-2 mb-4 text-body-sm text-muted-foreground">{t("pages.reports.accuracyScope")}</p>
          <EstimateAccuracy />
        </PanelSection>
      </TabPanel>
      <TabPanel idBase="reports" value="forecast" current={tab}>
        {/* Ahead: when the open work is done, and where my times are going (absent without its service). */}
        <ForecastSections />
      </TabPanel>
      <TabPanel idBase="reports" value="claude" current={tab}>
        {/* The period above, split between me and Claude (or a teammate who shares it). */}
        {tab === "claude" && (rangeValid ? <ClaudeSplitReport from={from} to={to} /> : null)}
      </TabPanel>
    </>
  );
}

/** A grouping's row count as a figure: loading "…", or failed (tap to retry). */
function countStat(label: string, q: { data?: { rows: unknown[] }; error: unknown; refetch: () => unknown }): StatItem {
  if (q.data) return { label, value: String(q.data.rows.length) };
  if (q.error) return { label, value: t("pages.reports.error"), tone: "danger", onClick: () => void q.refetch(), hint: t("common.retry") };
  return { label, value: "…" };
}
