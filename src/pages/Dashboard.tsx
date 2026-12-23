import { DateJump } from "@/components/app/DateJump";
import { failureText, errorText } from "@/lib/errorText";
import { keepPreviousData } from "@tanstack/react-query";
import { realSecondsByDay } from "@contracts/placement";
import { Fragment, cloneElement, isValidElement, useCallback, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useToday } from "@/hooks/useToday";
import {
  Plus,
  Settings2,
  Sun,
  Sunset,
} from "lucide-react";
import { CalendarDays, CalendarRange } from "@/components/app/icons";
import { trpc } from "@/lib/trpc";
import { visibleIssues, issueId } from "@/lib/issues";
import {
  addDays,
  dayKey,
  formatDuration,
  formatDurationLong,
  startOfDay,
  startOfWeek,
  findGaps,
  type TimeSpan,
} from "@contracts/time";
import { todoTimeByDay } from "@contracts/todo";
import {
  DASHBOARD_WIDGETS,
  type DashboardLayoutItem,
} from "@contracts/dashboard";
import { WorkspaceScopeProvider } from "@/lib/workspace/provider";
import { useWorkspace } from "@/lib/workspace/context";
import { placementsFor, useWorkspaceDeviceClass } from "@/lib/workspace/utils";
import type { ResolvedPlacement } from "@contracts/workspace/model";
import { dashboardSegments } from "@/lib/workspace/sketch";
import { FlowControlHost, flowControlProps, type FlowControlAttributes } from "@/lib/workspace/instrumentation";
import { WorkspaceInteractionBoundary } from "@/lib/workspace/interaction";
import { setSectionVisibility, type CustomizeTarget } from "@/lib/workspace/customize";
import { useWorkspaceActions } from "@/lib/workspace/actions";
import { usePeriod, type PeriodKind } from "@/hooks/usePeriod";
import { useWorkSchedule } from "@/hooks/useWorkSchedule";
import { effectiveTargetSeconds, effectiveTargetSecondsBetween, effectiveWorkSpans, openGap, suggestBreakMove, withDay } from "@contracts/workSchedule";
import { useDayHoursEdit } from "@/components/dashboard/useDayHoursEdit";
import { DayHoursBar, DayHoursSheet } from "@/components/dashboard/DayHoursEditor";
import { BreakSuggestion } from "@/components/dashboard/BreakSuggestion";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useDirtyClose } from "@/components/app/DirtyClose";
import type { PlannedEntry } from "@contracts/planned";
import { GapCutter } from "@/components/dashboard/GapCutter";
import { PlannedDialog } from "@/components/PlannedDialog";
import { useCollapsedColumns } from "@/hooks/useCollapsedColumns";
import { BUCKET_SCOPE } from "@/hooks/useBuckets";
import { useRenderTime, useTimers } from "@/hooks/useTimers";
import { dayReview } from "@/lib/flag";
import { weekRecap } from "@/lib/recap";
import { WeekRecapCard } from "@/components/dashboard/WeekRecapCard";
import { projectOf, rankProjects } from "@/lib/projectColors";
import { daysUntil, capitalize, dayMonth } from "@/lib/dates";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { PageHeader } from "@/components/app/PageHeader";
import { PeriodNav } from "@/components/app/PeriodNav";
import { PanelSection } from "@/components/app/Panel";
import { Link } from "react-router";
import { ErrorState } from "@/components/app/States";
import { ActiveTimerQuickControls, QuickControls, TickingElapsed, TimerRing } from "@/components/TimerControls";
import { QuickLog } from "@/components/QuickLog";
import {
  DayTimeline,
  type TimelineEntry,
} from "@/components/dashboard/DayTimeline";
import { PeriodBars, type DayStack } from "@/components/dashboard/PeriodBars";
import { PeriodSummary } from "@/components/dashboard/PeriodSummary";
import { StatStrip } from "@/components/app/StatStrip";
import { TasksBoard, type TaskColumn } from "@/components/dashboard/TasksBoard";
import {
  ActivityTable,
  ActivitySortControl,
  type ActivitySort,
  type ActivityRow,
} from "@/components/dashboard/ActivityTable";
import { toast } from "sonner";
import { useProviderName } from "@/hooks/useConnections";
import { dateFormat, t } from "@/i18n";
import { ModuleSlot } from "@/modules/ModuleHost";
import { isClosed, isWaiting } from "@contracts/categories";
import { gapNeighbours } from "@/lib/gapCuts";
import { placePendingTimers } from "@/lib/pendingTimers";
import { LiveTimerPanel, type LiveTarget } from "@/components/dashboard/LiveTimerPanel";
import { endOfBlock } from "@contracts/placement";
import { useAskTimerLog } from "@/hooks/useAskTimerLog";
import { topIssueTotals } from "@/lib/issueTotals";
import { runningTimers, userFocusTimer } from "@/lib/timerFocus";
import { freshData } from "@/lib/queryState";

const periodOptions = (): { value: PeriodKind; label: string; icon: typeof Sun; control: FlowControlAttributes }[] => [
  { value: "day", label: t("pages.dashboard.periodDay"), icon: Sun, control: flowControlProps("dashboard.period.day") },
  { value: "week", label: t("pages.dashboard.periodWeek"), icon: CalendarRange, control: flowControlProps("dashboard.period.week") },
  { value: "month", label: t("pages.dashboard.periodMonth"), icon: CalendarDays, control: flowControlProps("dashboard.period.month") },
];

const longDay = () =>
  dateFormat({ weekday: "long", day: "numeric", month: "long", year: "numeric" });
const monthYear = () => dateFormat({ month: "long", year: "numeric" });

/** The Customize popover's six sections (as before the workspace): shown or hidden, saved as a layout. */
function useDashboardLayout() {
  const { workspace, scope, clientInstanceId } = useWorkspace();
  const actions = useWorkspaceActions(scope, clientInstanceId);
  const utils = trpc.useUtils();
  const otherScope = useMemo(() => ({ surfaceId: "dashboard" as const, deviceClass: scope.deviceClass === "desktop" ? "mobile" as const : "desktop" as const }), [scope.deviceClass]);
  const otherActions = useWorkspaceActions(otherScope, clientInstanceId);
  // One tick after the other: each starts from the layout the previous one left.
  const queue = useRef<Promise<void>>(Promise.resolve());
  // What the user just ticked, shown at once and dropped once saved (or put back if it failed).
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  // Each section's last tick: an earlier one settling never drops a later one still saving.
  const lastTick = useRef<Record<string, number>>({});
  const shown = (anchorId: string) => ticked[anchorId] ?? workspace.placements.find(placement => placement.anchorId === anchorId)?.visible !== false;
  const layout: DashboardLayoutItem[] = DASHBOARD_WIDGETS
    .map(widget => `dashboard.${widget.id}`)
    .filter(anchorId => workspace.placements.some(placement => placement.anchorId === anchorId))
    .map(anchorId => ({ id: anchorId, visible: shown(anchorId) }));
  return {
    layout,
    isVisible: shown,
    toggle: (id: string) => {
      const visible = !shown(id);
      const tick = (lastTick.current[id] ?? 0) + 1;
      lastTick.current[id] = tick;
      setTicked(current => ({ ...current, [id]: visible }));
      const settle = () => {
        if (lastTick.current[id] === tick) setTicked(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
      };
      // Both Dashboard scopes, as the old setting was one for every device: this page's first, so it changes at once.
      const targets: CustomizeTarget[] = [{ scope, actions }, { scope: otherScope, actions: otherActions }].map(({ scope: target, actions: targetActions }) => ({
        scope: target,
        load: () => utils.workspace.get.fetch({ scope: target, clientInstanceId }, { staleTime: 0 }),
        apply: draft => targetActions.applyDraft(draft),
        discard: draftId => targetActions.discardDraft(draftId),
      }));
      queue.current = queue.current
        .then(() => setSectionVisibility(targets, id, visible))
        .then(async result => {
          if (result === "deferred") toast.info(t("pages.dashboard.prefDeferred"));
          else if (result === "conflict") toast.error(t("pages.dashboard.prefNotSaved", { message: t("pages.dashboard.prefConflict") }));
          else if (result === "studio-draft") toast.info(t("pages.dashboard.prefStudioDraft"));
          // The page shows the saved layout before the tick is let go: no flash of the old one in between.
          else await utils.workspace.get.fetch({ scope, clientInstanceId }, { staleTime: 0 });
        })
        .catch((error: unknown) => { toast.error(t("pages.dashboard.prefNotSaved", { message: failureText(error) })); })
        .finally(settle);
    },
  };
}


/**
 * The header's timer: the user's running one, else their last paused (a coding agent's only when the
 * user has none), with its time, paused, resumed or stopped from here (a stop asks to log, as
 * everywhere). The others are counted beside it; every one of them is in the stack of folders.
 */
function HeaderTimer() {
  const { timers, fetchedAt } = useTimers();
  const askTimerLog = useAskTimerLog();
  const timer = userFocusTimer(timers);
  if (!timer) return null;
  const running = timer.state === "running";
  // How many more run beside it (a coding agent's included; the shown one may be paused).
  const more = runningTimers(timers).filter(tm => tm !== timer).length;
  const toLog = timers
    .filter(tm => tm.state !== "running" && tm.pausedAt && tm.elapsedSeconds > 0)
    .sort((a, b) => new Date(a.pausedAt ?? 0).getTime() - new Date(b.pausedAt ?? 0).getTime());
  return (
    // The timer shows once (docs/design-system.md §7.1): on a laptop the sidebar's Now card holds it, so
    // here only what the card does not say (the stopped ones still to log); on a phone all of it.
    <span title={timer.issueKey} className={cn("mr-1 flex items-center gap-1.5 text-body-sm font-medium max-lg:border-r max-lg:pr-1", !(running && toLog.length > 0) && "lg:hidden")}>
      <span className="contents lg:hidden">
        <TimerRing running={running} />
        {running && <span className="sr-only">{t("pages.dashboard.timerRunning", { key: timer.issueKey })}</span>}
        <TickingElapsed state={timer.state} elapsedSeconds={timer.elapsedSeconds} fetchedAt={fetchedAt} className={running ? undefined : "text-warning"} />
        {/* Timers side by side: how many more run beside it (their rows in the timers sheet). */}
        {more > 0 && (
          <span className="text-caption text-muted-foreground tabular" title={t("ui.timer.alsoRunning")}>
            {t("ui.timer.moreRunning", { count: more })}
          </span>
        )}
        <ActiveTimerQuickControls />
      </span>
      {/* Stopped ones behind the running one ("Later"): still to log, never out of sight. */}
      {running && toLog.length > 0 && (
        <Button
          variant="ghost"
          title={t("pages.dashboard.toLogTitle")}
          className="text-warning"
          {...flowControlProps("dashboard.timer.logStopped")}
          onClick={() => {
            const [oldest] = toLog;
            if (oldest.pausedAt) askTimerLog(oldest);
          }}
        >
          {t("pages.dashboard.toLog", { count: toLog.length })}
        </Button>
      )}
    </span>
  );
}

function DashboardHeaderActions({ range, setKind, prev, next, reset, openAdd, futureDay, layout, toggle }: {
  range: ReturnType<typeof usePeriod>["range"];
  setKind: (kind: PeriodKind) => void;
  prev: () => void;
  next: () => void;
  reset: () => void;
  openAdd: () => void;
  futureDay: boolean;
  layout: DashboardLayoutItem[];
  toggle: (id: string) => void;
}) {
  const { workspace } = useWorkspace();
  const content: Record<string, ReactNode> = {
    "dashboard.period": (
      <>
        <SegmentedControl label={t("pages.dashboard.period")} value={range.kind} onChange={setKind} options={periodOptions()} />
        <PeriodNav
          onPrev={prev}
          onNext={next}
          onToday={reset}
          isCurrent={range.isCurrent}
          controls={{ prev: flowControlProps("dashboard.period.previous"), today: flowControlProps("dashboard.period.today"), next: flowControlProps("dashboard.period.next") }}
        />
      </>
    ),
    "dashboard.headerTimer": <FlowControlHost.Provider value="dashboard.headerTimer"><HeaderTimer /></FlowControlHost.Provider>,
    "dashboard.quickActions": (
      <Button onClick={openAdd} data-anchor="log-time" {...flowControlProps(futureDay ? "dashboard.plan" : "dashboard.logTime")}>
        <Plus className="h-4 w-4" />
        {futureDay ? t("ui.planned.plan") : t("pages.dashboard.logTime")}
      </Button>
    ),
    "dashboard.customize": (
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("pages.dashboard.customize")} title={t("pages.dashboard.customizeShort")} {...flowControlProps("dashboard.customize.open")}>
            <Settings2 className="h-4 w-4" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-60">
          <p className="mb-2 text-body-sm font-medium">{t("pages.dashboard.visibleSections")}</p>
          <ul className="grid gap-2">
            {layout.map(l => {
              const widget = DASHBOARD_WIDGETS.find(w => `dashboard.${w.id}` === l.id)!;
              const label = t(`pages.dashboard.widgets.${widget.id}`);
              return (
                <li key={l.id}>
                  <label className="flex items-center gap-2 text-body-sm">
                    <Checkbox checked={l.visible} onCheckedChange={() => toggle(l.id)} {...flowControlProps("dashboard.customize.toggle")} />
                    {label}
                  </label>
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </Popover>
    ),
  };
  return (
    <>
      {placementsFor(workspace, "dashboard.header").map(placement => <Fragment key={placement.anchorId}>{content[placement.anchorId]}</Fragment>)}
    </>
  );
}

function DashboardSections({ content }: { content: Record<string, ReactNode> }) {
  const { workspace } = useWorkspace();
  const renderAnchor = (anchorId: string): ReactNode => {
    const node = content[anchorId];
    const placement = workspace.placements.find(item => item.anchorId === anchorId);
    if (!isValidElement(node) || !placement) return node;
    if (node.type === PanelSection) return cloneElement(node as ReactElement<{ anchorId: string; variant: typeof placement.variant }>, { anchorId, variant: placement.variant });
    if (node.type === StatStrip) return cloneElement(node as ReactElement<{ anchorId: string; variant: typeof placement.variant }>, { anchorId, variant: placement.variant });
    if (anchorId === "dashboard.timeline") {
      const section = node as ReactElement<{ className?: string; "data-workspace-anchor"?: string; "data-workspace-variant"?: string }>;
      return cloneElement(section, {
        "data-workspace-anchor": anchorId,
        "data-workspace-variant": placement.variant,
        className: cn(section.props.className, placement.variant === "compact" && "p-3", placement.variant === "expanded" && "p-6 md:p-8"),
      });
    }
    return node;
  };
  // Customize's six sections already come empty when hidden (so a tick shows at once); the rest follow their placement.
  const shown = (placement: ResolvedPlacement) => Boolean(content[placement.anchorId]) && (CUSTOMIZABLE.has(placement.anchorId) || placement.visible);
  const inArea = (areaId: string) => workspace.placements
    .filter(placement => placement.areaId === areaId && shown(placement))
    .sort((a, b) => a.order - b.order || (a.anchorId < b.anchorId ? -1 : 1));
  // The secondary area is a band across the page above the timeline (the figures strip by default): the
  // timeline keeps the whole width. The same composition draws the Studio's picture of this page.
  const top = inArea("dashboard.secondary");
  const { lead, segments } = dashboardSegments(inArea("dashboard.primary").map(placement => placement.anchorId));
  // On a phone (the "mobile" class, under 1024 px) the timeline comes first and the figures right after it:
  // CSS order only, the same markup on the server and the client. The Studio draws the phone the same way.
  return (
    <div className="flex flex-col">
      {top.map(item => <Fragment key={item.anchorId}>{renderAnchor(item.anchorId)}</Fragment>)}
      {lead && <div className="border-b p-5 max-lg:order-first md:p-6">{renderAnchor(lead)}</div>}
      {segments.map(segment => segment.kind === "band"
        ? <Fragment key={segment.anchorId}>{renderAnchor(segment.anchorId)}</Fragment>
        : <SectionRow key={String(segment.items[0])} items={segment.items} renderAnchor={renderAnchor} />)}
      {inArea("dashboard.desk").map(placement => <Fragment key={placement.anchorId}>{renderAnchor(placement.anchorId)}</Fragment>)}
    </div>
  );
}

/**
 * Recent activity at its block's density (the workspace variant, docs/design-system.md §7.1): compact one
 * row of tiles, default two, expanded three; what is past them stays one "Show all" away.
 */
function ActivityRows({ rows, sort }: { rows: ActivityRow[]; sort: ActivitySort }) {
  const { workspace } = useWorkspace();
  const variant = workspace.placements.find(placement => placement.anchorId === "dashboard.activity")?.variant;
  return <ActivityTable rows={rows} sort={sort} budget={variant === "compact" ? 1 : variant === "expanded" ? 3 : 2} />;
}

/** The sections Customize shows and hides: their content is already empty when hidden. */
const CUSTOMIZABLE = new Set(DASHBOARD_WIDGETS.map(widget => `dashboard.${widget.id}`));

/** A row of sections: My issues and Recent activity stack in one column beside the summary. */
function SectionRow({ items, renderAnchor }: { items: readonly (string | readonly string[])[]; renderAnchor: (anchorId: string) => ReactNode }) {
  const summary = items.includes("dashboard.summary");
  const nodes = items.map(item => typeof item === "string"
    ? <Fragment key={item}>{renderAnchor(item)}</Fragment>
    : (
      // Beside the summary, one cell of the same height (a bento row): My issues fills it with as many
      // cards as fit (the rest hidden, then "Show all N"). Never a column shorter than its neighbour with
      // white space under it. From the row's own width (a region), not the window's.
      <div key="dashboard.tasks+activity" data-fill={summary || undefined} className={cn("group/row min-w-0", summary && "@l:relative @l:min-h-[26rem]")}>
        {item.map(anchorId => <Fragment key={anchorId}>{renderAnchor(anchorId)}</Fragment>)}
      </div>
    ));
  return (
    <div className="region border-b">
      <div className={cn("grid", summary && items.some(item => typeof item !== "string") && "@l:grid-cols-[minmax(0,0.8fr)_minmax(0,1.45fr)]")}>{nodes}</div>
    </div>
  );
}

function DashboardContent() {
  const provider = useProviderName();
  const { range, setKind, prev, next, reset, jumpTo } = usePeriod("day");
  const { layout, isVisible, toggle } = useDashboardLayout();
  const today = useToday();
  const [logOpen, setLogOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [editingPlanned, setEditingPlanned] = useState<PlannedEntry | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  const [activitySort, setActivitySort] = useState<ActivitySort>("last");

  const title =
    range.kind === "day"
      ? capitalize(longDay().format(range.from))
      : range.kind === "week"
        ? t("pages.dashboard.weekTitle", {
            from: dayMonth(range.from),
            to: dayMonth(addDays(range.to, -1)),
          })
        : capitalize(monthYear().format(range.from));

  const stats = trpc.stats.dashboard.useQuery();
  const issues = trpc.issues.all.useQuery();
  // My work as this device's bucket shows it; time (the timeline, the totals) still counts everywhere.
  const bucketIssues = trpc.issues.all.useQuery(BUCKET_SCOPE);
  // Another period keeps the last one on screen until its own arrives: no
  // skeleton between days, and what stands on the timeline (a module's tree) stays.
  const logs = trpc.worklogs.list.useQuery(
    { from: range.from.toISOString(), to: range.to.toISOString() },
    { placeholderData: keepPreviousData }
  );
  const recentFrom = useMemo(() => addDays(startOfDay(today), -13), [today]);
  // Up to the end of today: time pre-logged on future days isn't "recent".
  const recentTo = useMemo(() => addDays(startOfDay(today), 1), [today]);
  const recent = trpc.worklogs.list.useQuery({
    from: recentFrom.toISOString(),
    to: recentTo.toISOString(),
  });
  const plannedFrom = new Date(Math.min(range.from.getTime(), recentFrom.getTime(), startOfWeek(today).getTime()));
  const plannedTo = new Date(Math.max(range.to.getTime(), recentTo.getTime(), addDays(startOfWeek(today), 7).getTime()));
  const planned = trpc.planned.list.useQuery(
    { from: plannedFrom.toISOString(), to: plannedTo.toISOString() },
    { placeholderData: keepPreviousData }
  );
  // Kept the same array between renders: the targets below depend on it.
  const plannedEntries = useMemo(() => planned.data ?? [], [planned.data]);
  // TODO time in the period: beside the logged time, never added to it.
  const todoSessions = trpc.todos.sessions.useQuery(
    { from: range.from.toISOString(), to: range.to.toISOString() },
    { placeholderData: keepPreviousData, enabled: isVisible("dashboard.timeline") }
  );
  const todoSpans = useMemo(() => todoSessions.data ?? [], [todoSessions.data]);
  const todoByDay = useMemo(() => todoTimeByDay(todoSpans), [todoSpans]);
  const { timers } = useTimers();
  const askTimerLog = useAskTimerLog();
  // Today on screen: its parts show the time tracked and not yet logged (they tick, not the page).
  const pending = range.from <= today && today < range.to;

  const issueByKey = useMemo(
    () => new Map((issues.data ?? []).map(i => [issueId(i), i])),
    [issues.data]
  );

  // Totals per project / issue / day for the period on screen.
  const derived = useMemo(() => {
    const byProject = new Map<string, number>();
    let logged = 0;
    const byDay = new Map<string, Map<string, number>>();
    for (const w of logs.data ?? []) {
      const project = projectOf(w.issueKey);
      byProject.set(
        project,
        (byProject.get(project) ?? 0) + w.timeSpentSeconds
      );
      logged += w.timeSpentSeconds;
      const key = dayKey(new Date(w.started));
      const day = byDay.get(key) ?? new Map<string, number>();
      day.set(project, (day.get(project) ?? 0) + w.timeSpentSeconds);
      byDay.set(key, day);
    }
    // The hours worked: each day's entries counted once where they run in parallel.
    const worked = realSecondsByDay((logs.data ?? []).map(w => ({ start: new Date(w.started), seconds: w.timeSpentSeconds })));
    const total = [...worked.values()].reduce((a, s) => a + s, 0);
    return { byDay, worked, total, logged, ...rankProjects(byProject) };
  }, [logs.data]);

  // Vacation removes only its intersection with the schedule; work and travel never change the target.
  const schedule = useWorkSchedule();
  const { forDay, versions, overrides } = schedule;
  // The day's own hours, edited on its timeline (drag) or as fields (phones, and without dragging).
  const hoursEdit = useDayHoursEdit(range.from);
  const [hoursSheet, setHoursSheet] = useState(false);
  const phone = useMediaQuery("(max-width: 639px)", false);
  const targetFor = useCallback(
    (date: Date) => effectiveTargetSeconds(date, forDay(date), plannedEntries),
    [forDay, plannedEntries]
  );
  const todayTarget = targetFor(today);
  const recap = useMemo(
    () => weekRecap(recent.data ?? [], today, targetFor),
    [recent.data, today, targetFor]
  );

  const weeklyTarget = effectiveTargetSecondsBetween(startOfWeek(today), 7, versions, plannedEntries, overrides);
  const target = effectiveTargetSecondsBetween(range.from, range.days.length, versions, plannedEntries, overrides);

  const issueTotals = useMemo(() => topIssueTotals(logs.data ?? [], issueByKey), [logs.data, issueByKey]);

  const timelineEntries: TimelineEntry[] = (logs.data ?? []).map(w => ({
    // A worklog's remote id is unique only on its own issue and tracker: the block's key says all three.
    id: `w:${issueId(w)}:${w.remoteId}`,
    issueKey: w.issueKey,
    connectionId: w.connectionId,
    remoteId: issueByKey.get(issueId(w))?.remoteId,
    summary: issueByKey.get(issueId(w))?.summary,
    start: new Date(w.started),
    seconds: w.timeSpentSeconds,
  }));
  // Timers side by side: one live block each, in lanes; the user's own (else the one started last) carries
  // its Pause / Stop, never a coding agent's while the user runs one.
  const runningNow = runningTimers(timers);
  const running = userFocusTimer(runningNow);
  // One element per timer, so the timeline's renders never redraw it.
  const liveKey = running ? issueId(running) : null;
  const liveControls = useMemo(
    () => (running ? <QuickControls key={liveKey} issueKey={running.issueKey} connectionId={running.connectionId} compact part="all" /> : undefined),
    // Only when the timer it acts on changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveKey]
  );
  if (range.kind === "day" && range.isCurrent) {
    for (const tm of runningNow) {
      const id = tm === running ? "live" : `live:${issueId(tm)}`;
      // Approximation: a running timer is drawn as ending now. With holes cut in it: where its pieces are.
      const pieces = tm.pieces?.filter(p => endOfBlock(p) > range.from.getTime()) ?? [];
      const blocks = pieces.length > 0 ? pieces : [{ start: tm.trackedFrom, seconds: tm.elapsedSeconds }];
      blocks.forEach((b, i) =>
        timelineEntries.push({
          // Its last piece is the one running: its Pause / Stop sit there.
          id: i === blocks.length - 1 ? id : `${id}#${i}`,
          issueKey: tm.issueKey,
          connectionId: tm.connectionId,
          summary: issueByKey.get(issueId(tm))?.summary,
          start: new Date(b.start),
          seconds: b.seconds,
          live: true,
        })
      );
    }
  }

  // Holes of the working day still to log: open weeks only, up to now.
  const dayView = range.kind === "day";
  const weekStatus = trpc.weeks.status.useQuery(
    { week: dayKey(range.from) },
    { enabled: dayView }
  );
  // A draft of the day's hours shows at once: its breaks, off-hours and holes.
  const daySchedule = hoursEdit.draft ? withDay(forDay(range.from), range.from, hoursEdit.draft) : forDay(range.from);
  const holesUntil = useRenderTime();
  // A stopped timer's time is tracked, just not logged yet: drawn where logging
  // it would put it ("Later" keeps it here), and never a hole (filling it would
  // count that time twice).
  if (dayView) {
    for (const p of placePendingTimers({ day: range.from, now: holesUntil, timers, occupied: timelineEntries, schedule: daySchedule }))
      // Split around a break as logging it would be: one block per piece, each opening the same timer.
      p.parts.forEach((part, i) =>
        timelineEntries.push({
          id: i === 0 ? `pending:${issueId(p.timer)}` : `pending:${issueId(p.timer)}#${i}`,
          issueKey: p.timer.issueKey,
          connectionId: p.timer.connectionId ?? undefined,
          summary: issueByKey.get(issueId(p.timer))?.summary,
          start: part.start,
          seconds: part.seconds,
          pending: true,
        })
      );
  }
  // Not before the day's own hours, worklogs and planned time are read: holes at the weekly break, or the
  // whole day as a hole before its worklogs (or with another day's still on screen), would be offered meanwhile.
  // Its last read answered too: time logged elsewhere since an older read would show as a hole.
  const dayLoaded = freshData(logs) && freshData(planned);
  const missing =
    dayView && dayLoaded && !schedule.isPending && weekStatus.data === null && range.from.getTime() <= today.getTime()
      ? effectiveWorkSpans(range.from, daySchedule, plannedEntries).flatMap(work => {
          const end = new Date(Math.min(work.start.getTime() + work.seconds * 1000, holesUntil.getTime()));
          return end <= work.start ? [] : findGaps(timelineEntries, work.start, end, 1);
        })
      : [];
  // The hole reaching now: a timer can start from its start (Play on it). None while one runs.
  const openHole = running ? null : openGap(missing, holesUntil);
  const [gap, setGap] = useState<TimeSpan | null>(null);
  const [live, setLive] = useState<LiveTarget | null>(null);
  const { start: startDraft } = hoursEdit;
  const startHoursEdit = useCallback(() => {
    setGap(null);
    startDraft();
  }, [startDraft, setGap]);
  const openHoursSheet = useCallback(() => setHoursSheet(true), []);
  // "You worked through your break": offered under the timeline of an open, past or current day.
  const breakMove =
    dayView && dayLoaded && !hoursEdit.draft && !schedule.isPending && weekStatus.data === null && range.from.getTime() <= today.getTime()
      ? suggestBreakMove(range.from, daySchedule, timelineEntries, holesUntil)
      : null;
  // Leaving a day whose hours are being edited (another period, another day): asked first when changed.
  const pendingNav = useRef<(() => void) | null>(null);
  const leaveHours = useDirtyClose(() => {
    hoursEdit.cancel();
    pendingNav.current?.();
    pendingNav.current = null;
  });
  const guarded =
    <A extends unknown[]>(go: (...args: A) => void) =>
    (...args: A) => {
      if (!hoursEdit.draft) return go(...args);
      pendingNav.current = () => go(...args);
      leaveHours.markDirty(hoursEdit.dirty);
      leaveHours.onOpenChange(false);
    };
  // The worklogs next to the hole, which it can extend instead of a tiny new one.
  const neighbours = useMemo(
    () =>
      gap
        ? gapNeighbours(
            (logs.data ?? []).map(w => ({
              id: w.id,
              issueKey: w.issueKey,
              connectionId: w.connectionId,
              start: new Date(w.started).getTime(),
              seconds: w.timeSpentSeconds,
              comment: w.comment,
              // Locked on its tracker or in conflict there: left as it is.
              editable: !w.sink.locked && w.sink.state !== "conflict",
            })),
            gap
          )
        : { before: null, after: null },
    [gap, logs.data]
  );
  // "Log time" logs on the day on screen, not always on today.
  const logDay = dayView && !range.isCurrent ? range.from : undefined;
  const futureDay = dayView && dayKey(range.from) > dayKey(today);
  const openAdd = () => {
    if (futureDay) setPlanOpen(true);
    else setLogOpen(true);
  };
  const editPlanned = (entry: PlannedEntry) => {
    setEditingPlanned(entry);
    setPlanOpen(true);
  };
  // A running timer's block opens its panel; pressed again, it closes.
  const openLiveTimer = (entry: TimelineEntry, el: HTMLElement) => setLive(at => (at?.timer === issueId(entry) ? null : { timer: issueId(entry), el }));
  const closeLive = () => setLive(null);
  // A stopped timer on the timeline asks to be logged again, as at its stop.
  const logPending = (entry: TimelineEntry) => {
    // Its pieces are "pending:<id>#<n>": a key may hold a "#" itself (acme/web#1).
    const tm = timers.find(x => entry.id === `pending:${issueId(x)}` || entry.id.startsWith(`pending:${issueId(x)}#`));
    if (!tm?.pausedAt) return;
    askTimerLog(tm);
  };

  const stacks: DayStack[] = range.days.map(day => ({
    day,
    parts: [
      ...(
        derived.byDay.get(dayKey(day)) ?? new Map<string, number>()
      ).entries(),
    ].map(([project, seconds]) => ({ project, seconds })),
    worked: derived.worked.get(dayKey(day)),
  }));

  const tasksCollapsed = useCollapsedColumns("dashboard");
  // My issues by status category, for the mini board.
  const columns: TaskColumn[] = useMemo(() => {
    // My work only: what is assigned to me (favorites of others stay out).
    const mine = visibleIssues(bucketIssues.data ?? []).filter(i => i.isMine);
    const pick = (keep: (category: string) => boolean) => mine.filter(i => keep(i.category));
    const byDue = (
      a: { dueDate: string | null },
      b: { dueDate: string | null }
    ) => ((a.dueDate ?? "9999") < (b.dueDate ?? "9999") ? -1 : 1);
    const todo = pick(isWaiting).sort(byDue);
    const doing = pick(c => c === "doing").sort(byDue);
    const done = pick(isClosed);
    return [
      {
        title: t("pages.dashboard.todo"),
        tone: "danger",
        issues: todo.slice(0, 5),
        total: todo.length,
      },
      {
        title: t("pages.dashboard.doing"),
        tone: "warning",
        issues: doing.slice(0, 5),
        total: doing.length,
      },
      {
        title: t("pages.dashboard.done"),
        tone: "success",
        issues: done.slice(0, 5),
        total: done.length,
      },
    ];
  }, [bucketIssues.data]);

  const activity: ActivityRow[] = useMemo(() => {
    const rows = new Map<string, ActivityRow>();
    for (const w of recent.data ?? []) {
      const at = new Date(w.started);
      const id = issueId(w);
      const row = rows.get(id);
      const issue = issueByKey.get(id);
      if (!row) {
        rows.set(id, {
          issueKey: w.issueKey,
          connectionId: w.connectionId,
          remoteId: issue?.remoteId,
          summary: issue?.summary,
          status: issue?.status,
          category: issue?.category,
          lastComment: w.comment,
          lastAt: at,
          seconds: w.timeSpentSeconds,
        });
      } else {
        row.seconds += w.timeSpentSeconds;
        if (at > row.lastAt) {
          row.lastAt = at;
          row.lastComment = w.comment || row.lastComment;
        } else if (!row.lastComment && w.comment) {
          // Newest first: an empty latest comment falls back to an older one.
          row.lastComment = w.comment;
        }
      }
    }
    // All of them: the strip ranks, then keeps the first few.
    return [...rows.values()];
  }, [recent.data, issueByKey]);

  const openIssues = visibleIssues(bucketIssues.data ?? []).filter(
    i => !isClosed(i.category)
  );
  const overdue = openIssues
    .filter(i => i.dueDate && (daysUntil(i.dueDate, today) ?? 0) < 0)
    .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : 1));
  // Mine, as in My issues' "In progress" column (not everyone's I can see).
  const inProgress = openIssues.filter(
    i => i.category === "doing" && i.isMine
  ).length;

  // A short, rule-based note: what deserves attention right now.
  const note = (() => {
    if (overdue.length > 0) {
      const oldest = overdue[0];
      const days = -(daysUntil(oldest.dueDate!, today) ?? 0);
      return overdue.length === 1
        ? t("pages.dashboard.overdueOne", { key: oldest.key, days, count: days })
        : t("pages.dashboard.overdueMany", { count: overdue.length, key: oldest.key, days });
    }
    if (todayTarget === 0) {
      return stats.data ? t("pages.dashboard.notWorkingDay") : undefined;
    }
    if (stats.data && stats.data.todaySeconds < todayTarget) {
      return t("pages.dashboard.remaining", {
        duration: formatDurationLong(todayTarget - stats.data.todaySeconds),
      });
    }
    return stats.data ? t("pages.dashboard.goalReached") : undefined;
  })();

  const periodLabel =
    range.kind === "day"
      ? range.isCurrent
        ? t("pages.dashboard.hoursToday")
        : t("pages.dashboard.hoursDay")
      : range.kind === "week"
        ? t("pages.dashboard.hoursWeek")
        : t("pages.dashboard.hoursMonth");

  const show = {
    timeline: isVisible("dashboard.timeline"),
    stats: isVisible("dashboard.stats"),
    summary: isVisible("dashboard.summary"),
    tasks: isVisible("dashboard.tasks"),
    activity: isVisible("dashboard.activity"),
    recap: isVisible("dashboard.recap"),
  };

  return (
    <>
      <ModuleSlot id="dashboard-overlay" />
      <PageHeader
        sticky
        title={title}
        documentTitle={t("pages.dashboard.documentTitle")}
        titleAddon={
          <>
            <Popover open={pickOpen} onOpenChange={setPickOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  size="icon-sm"
                  className="rounded-md"
                  aria-label={t("pages.dashboard.pickDate")}
                  {...flowControlProps("dashboard.period.pickDate")}
                >
                  <CalendarDays className="h-4 w-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-3">
                <label
                  htmlFor="dash-date"
                  className="mb-1.5 block text-body-sm font-medium"
                >
                  {t("pages.dashboard.goToDay")}
                </label>
                <DateJump
                  id="dash-date"
                  value={dayKey(range.from)}
                  className="w-auto"
                  onPick={d => {
                    guarded(jumpTo)(d);
                    setPickOpen(false);
                  }}
                />
              </PopoverContent>
            </Popover>
            <ModuleSlot id="dashboard-action" />
          </>
        }
        actions={
          <DashboardHeaderActions
            range={range}
            setKind={guarded(setKind)}
            prev={guarded(prev)}
            next={guarded(next)}
            reset={guarded(reset)}
            openAdd={openAdd}
            futureDay={futureDay}
            layout={layout}
            toggle={toggle}
          />
        }
      />


      {(() => {
        const sections: Record<string, ReactNode> = {
        "dashboard.timeline": show.timeline && (
          <section
            aria-label={t("pages.dashboard.periodTrend")}
            aria-busy={logs.isPlaceholderData}
            className={cn("min-w-0 transition-opacity", logs.isPlaceholderData && "opacity-60")}
          >
            {logs.isPending ? (
              <Skeleton className="h-64 rounded-xl" />
            ) : logs.error ? (
              <ErrorState message={errorText(logs.error)} onRetry={() => logs.refetch()} />
            ) : range.kind === "day" ? (
              <>
                <DayHoursBar
                  edit={hoursEdit}
                  locked={!!weekStatus.data}
                  onStart={startHoursEdit}
                  onFields={openHoursSheet}
                  fieldsOnly={phone}
                />
                <DayTimeline
                  day={range.from}
                  entries={timelineEntries}
                  colorOf={derived.colorOf}
                  schedule={daySchedule}
                  missing={missing}
                  onGap={setGap}
                  openHole={hoursEdit.draft ? null : openHole}
                  floor={<ModuleSlot id="dashboard-perch" />}
                  todoSpans={todoSpans}
                  liveControls={liveControls}
                  liveControlsFor="live"
                  liveRow={range.isCurrent}
                  onPending={logPending}
                  onLive={openLiveTimer}
                  openLive={live?.timer ?? null}
                  plannedEntries={plannedEntries}
                  onEditPlanned={editPlanned}
                  hoursEdit={
                    hoursEdit.draft && hoursEdit.axis
                      ? { draft: hoursEdit.draft, onChange: hoursEdit.setDraft, axis: hoursEdit.axis, onSubmit: hoursEdit.submit }
                      : undefined
                  }
                />
                {live && <LiveTimerPanel at={live} summary={issueByKey.get(live.timer)?.summary} remoteId={issueByKey.get(live.timer)?.remoteId} onClose={closeLive} />}
                {breakMove && <BreakSuggestion day={range.from} move={breakMove} className="mt-2" />}
                {/* Mounted only while used: nothing extra renders with every tick of a running timer. */}
                {hoursSheet && <DayHoursSheet day={range.from} edit={hoursEdit} open onOpenChange={setHoursSheet} />}
                {hoursEdit.draft && leaveHours.confirm}
              </>
            ) : (
              <PeriodBars
                stacks={stacks}
                colorOf={derived.colorOf}
                targetFor={targetFor}
                dense={range.kind === "month"}
                pending={pending}
                parallel={todoByDay}
              />
            )}
          </section>
        ),
        // The figures across the page above the timeline: one row, no cover (B3, docs/work/ui-density.md).
        "dashboard.stats": show.stats && (stats.isPending ? (
          <div className="border-b px-5 py-3 md:px-6"><Skeleton className="h-12 rounded-lg" /></div>
        ) : stats.error ? (
          <div className="border-b p-5 md:p-6"><ErrorState message={errorText(stats.error)} onRetry={() => stats.refetch()} /></div>
        ) : (
          <StatStrip
            label={t("views.dashboard.quickStats.title")}
            items={[
              { label: t("pages.dashboard.overdue"), value: String(overdue.length), tone: overdue.length > 0 ? "danger" : undefined, hint: note },
              { label: t("pages.dashboard.inProgress"), value: String(inProgress) },
              {
                label: t("pages.dashboard.week"),
                lead: true,
                value: formatDuration(stats.data.weekSeconds),
                extra: weeklyTarget > 0 ? <span className="text-caption text-muted-foreground tabular">{t("pages.timesheet.ofGoal", { goal: formatDuration(weeklyTarget) })}</span> : undefined,
                meter: weeklyTarget > 0 ? { value: stats.data.weekSeconds, max: weeklyTarget, label: t("pages.timesheet.ofGoal", { goal: formatDuration(weeklyTarget) }) } : undefined,
              },
              { label: t("pages.dashboard.month"), value: formatDuration(stats.data.monthSeconds) },
              { label: t("pages.dashboard.open"), value: String(stats.data.openIssueCount) },
            ]}
          />
        )),
        "dashboard.summary": show.summary && (
          <PanelSection
            title={t("pages.dashboard.summary")}
            className="border-b @l:border-b-0 @l:border-r"
            busy={logs.isPlaceholderData}
            actions={pending && (
              <Button variant="outline" size="sm" onClick={() => dayReview.set(true)} {...flowControlProps("dashboard.closeDay")}>
                <Sunset className="h-4 w-4" />
                {t("pages.dashboard.closeDay")}
              </Button>
            )}
          >
            {logs.isPending ? (
              <Skeleton className="h-80" />
            ) : logs.error ? (
              <ErrorState message={errorText(logs.error)} onRetry={() => logs.refetch()} />
            ) : (
              <PeriodSummary
                label={periodLabel}
                totalSeconds={derived.total}
                loggedSeconds={range.kind === "day" ? undefined : derived.logged}
                targetSeconds={target}
                legend={derived.legend}
                issues={issueTotals}
                colorOf={derived.colorOf}
                pending={pending}
                celebrate={range.kind === "day" && pending}
              />
            )}
          </PanelSection>
        ),
        "dashboard.tasks": show.tasks && (
          <PanelSection
            title={t("pages.dashboard.myIssues")}
            className="@l:group-data-[fill]/row:absolute @l:group-data-[fill]/row:inset-0 @l:group-data-[fill]/row:flex @l:group-data-[fill]/row:flex-col"
            actions={<Button asChild variant="outline" size="sm"><Link to="/board" {...flowControlProps("dashboard.tasks.openBoard")}>{t("pages.dashboard.openBoard")}</Link></Button>}
          >
            {bucketIssues.isPending ? (
              <Skeleton className="h-72" />
            ) : bucketIssues.error ? (
              <ErrorState message={errorText(bucketIssues.error)} onRetry={() => bucketIssues.refetch()} />
            ) : (
              <TasksBoard columns={columns} collapsed={tasksCollapsed.collapsed} onToggle={tasksCollapsed.toggle} />
            )}
          </PanelSection>
        ),
        "dashboard.activity": show.activity && (
          <PanelSection
            title={t("pages.dashboard.recentActivity")}
            actions={activity.length > 1 && <ActivitySortControl value={activitySort} onChange={setActivitySort} />}
          >
            {recent.isPending ? (
              <Skeleton className="h-28" />
            ) : recent.error ? (
              <ErrorState message={errorText(recent.error)} onRetry={() => recent.refetch()} />
            ) : (
              <ActivityRows rows={activity} sort={activitySort} />
            )}
          </PanelSection>
        ),
        "dashboard.recap": show.recap && (
          <PanelSection title={t("pages.dashboard.yourWeek")} className="border-t">
            {recent.isPending ? (
              <Skeleton className="h-28" />
            ) : recent.error ? (
              <ErrorState message={errorText(recent.error)} onRetry={() => recent.refetch()} />
            ) : (
              <WeekRecapCard recap={recap} targetFor={targetFor} pending summaryOf={top => issueByKey.get(issueId(top))?.summary} />
            )}
          </PanelSection>
        ),
        "dashboard.desk": (
          <ModuleSlot
            id="dashboard-widget"
            frame={boxes => (
              <PanelSection title={t("pages.dashboard.desk")} className="border-t [&:not(:has([data-module]:not([hidden])))]:hidden">
                <div className="grid gap-4 md:grid-cols-2">{boxes}</div>
              </PanelSection>
            )}
          />
        ),
      };
        return <DashboardSections content={sections} />;
      })()}

      <PlannedDialog
        day={range.from}
        entry={editingPlanned}
        open={planOpen}
        onOpenChange={open => {
          setPlanOpen(open);
          if (!open) setEditingPlanned(null);
        }}
        onLogActual={() => setLogOpen(true)}
      />
      <Dialog open={logOpen} onOpenChange={setLogOpen}>
        <DialogContent closeProps={flowControlProps("dashboard.quickLog.cancel")}>
          <DialogHeader>
            <DialogTitle>{t("pages.dashboard.logTime")}</DialogTitle>
            <DialogDescription>
              {logDay
                ? t("pages.dashboard.logOnDay", {
                    provider,
                    day: dateFormat({ weekday: "long", day: "numeric", month: "long" }).format(logDay),
                  })
                : t("pages.dashboard.logPick", { provider })}
            </DialogDescription>
          </DialogHeader>
          <QuickLog day={logDay} onLogged={() => setLogOpen(false)} saveControl={flowControlProps("dashboard.quickLog.save")} />
        </DialogContent>
      </Dialog>
      <GapCutter
        gap={gap}
        neighbours={neighbours}
        open={!!gap && !!openHole && gap.start.getTime() === openHole.start.getTime()}
        onOpenChange={open => !open && setGap(null)}
      />
    </>
  );
}

export default function Dashboard() {
  const deviceClass = useWorkspaceDeviceClass();
  return (
    <WorkspaceScopeProvider scope={{ surfaceId: "dashboard", deviceClass }}>
      <WorkspaceInteractionBoundary><DashboardContent /></WorkspaceInteractionBoundary>
    </WorkspaceScopeProvider>
  );
}
