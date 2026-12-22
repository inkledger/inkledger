import { timeOfDay } from "@/lib/dates";
import { failureText } from "@/lib/errorText";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Loader2,
  Plus,
  Sunset,
  TriangleAlert,
} from "lucide-react";
import { Clock } from "@/components/app/icons";
import {
  formatDuration,
  formatDurationLong,
  formatSeconds,
  MAX_WORKLOG_SECONDS,
  parseDurationToSeconds,
  startOfDay,
  addDays,
  dayKey,
  roundToMinute,
} from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { logSpan } from "@/lib/timerLog";
import { timerOnDay } from "@/lib/timerDay";
import { issueId } from "@/lib/issues";
import { useTimers } from "@/hooks/useTimers";
import { useBlockPlacement } from "@/hooks/useBlockPlacement";
import { partsInput, placeBlock, type Block, type Occupied } from "@contracts/placement";
import { useInvalidateWorklogs } from "@/hooks/useInvalidateWorklogs";
import {
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { GoalProgress } from "@/components/dashboard/PeriodSummary";
import { SectionLabel } from "@/components/app/PageHeader";
import { ErrorState } from "@/components/app/States";
import { projectOf } from "@/lib/projectColors";
import { cn } from "@/lib/utils";
import { surface } from "@/components/app/surface";
import { BreakSuggestion } from "@/components/dashboard/BreakSuggestion";
import { toast } from "sonner";
import { useWorkSchedule } from "@/hooks/useWorkSchedule";
import { minutesOf, missingSpans, suggestBreakMove, weekdayIndex } from "@contracts/workSchedule";
import { useProviderName } from "@/hooks/useConnections";
import { t } from "@/i18n";
import { workedSeconds } from "@/lib/worked";

type Draft = {
  issueKey: string;
  connectionId?: number | null;
  include: boolean;
  duration: string;
  /** Edited by hand: keep it; otherwise running timers count up to confirm. */
  touched: boolean;
  comment: string;
};
type RowStatus = "idle" | "saving" | "done" | "error";

/** Read at event time (handlers), never during render. */
const nowMs = () => Date.now();

/** The day review's content (DayReview.tsx draws its sheet): loaded on demand. */
export function DayReviewBody({ onDirty }: { onDirty?: (dirty: boolean) => void }) {
  const provider = useProviderName();
  const [now] = useState(() => new Date());
  const today = useMemo(() => startOfDay(now), [now]);
  const { timers, fetchedAt } = useTimers();
  const { forDay, targetFor } = useWorkSchedule();
  const issues = trpc.issues.all.useQuery(undefined, { staleTime: 60_000 });
  // Today's worklogs and timers: where the batch may go (never over them).
  const placement = useBlockPlacement(today);
  const logs = trpc.worklogs.list.useQuery({
    from: today.toISOString(),
    to: addDays(today, 1).toISOString(),
  });
  const invalidate = useInvalidateWorklogs();
  const utils = trpc.useUtils();
  const create = trpc.worklogs.create.useMutation();

  const summaries = useMemo(
    () => new Map((issues.data ?? []).map(i => [issueId(i), i.summary])),
    [issues.data]
  );
  const draftFor = (t: (typeof timers)[number]): Draft => ({
    issueKey: t.issueKey,
    connectionId: t.connectionId,
    // Only today's time is preselected: one stopped on an earlier day is logged from its timer.
    include: t.elapsedSeconds >= 60 && timerOnDay(t, today, new Date(nowMs())),
    // Run beside other timers: its default share of the time together, as its own log would offer.
    duration: formatSeconds(roundToMinute(t.defaultSeconds), { days: false }),
    touched: false,
    comment: t.note,
  });
  const [drafts, setDrafts] = useState<Draft[]>(() => timers.map(draftFor));
  const [status, setStatus] = useState<Record<string, RowStatus>>({});
  // Timers started, or logged elsewhere, while the sheet is open: the rows
  // follow (a gone timer would fail as "already logged"). Rows this sheet
  // already handled stay, with their outcome. Adjusted while rendering, as
  // React suggests for state derived from a changed prop.
  const timerKeys = timers.map(t => issueId(t)).join(" ");
  const [seenKeys, setSeenKeys] = useState(timerKeys);
  if (seenKeys !== timerKeys) {
    setSeenKeys(timerKeys);
    const live = new Set(timers.map(t => issueId(t)));
    const kept = drafts.filter(
      d => live.has(issueId(d)) || (status[issueId(d)] ?? "idle") !== "idle"
    );
    const known = new Set(kept.map(d => issueId(d)));
    const added = timers.filter(t => !known.has(issueId(t))).map(draftFor);
    if (added.length > 0 || kept.length !== drafts.length) setDrafts([...kept, ...added]);
  }
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);

  const target = targetFor(today);
  // The hours worked today: parallel work once.
  const logged = workedSeconds(logs.data ?? []);

  // Working time of today's schedule covered neither by worklogs nor by
  // timers (each up to its stop), breaks excluded.
  const gaps = useMemo(
    () =>
      placement.ready
        ? missingSpans(today, forDay(today), placement.occupied, now)
        : [],
    [placement.ready, placement.occupied, today, now, forDay]
  );

  // Worked through the break with a gap as long: moving the break is offered (open weeks only).
  const week = trpc.weeks.status.useQuery({ week: dayKey(today) });
  const breakMove = placement.ready && week.data === null ? suggestBreakMove(today, forDay(today), placement.occupied, now) : null;

  // Running timers keep counting while the sheet is open: untouched rows
  // take their live value when the batch is confirmed.
  const liveSeconds = (id: string): number | null => {
    const t = timers.find(x => issueId(x) === id);
    if (!t || t.state !== "running") return null;
    // Timers running side by side share the time since: an equal part each.
    const together = Math.max(1, timers.filter(x => x.state === "running").length);
    return roundToMinute(t.defaultSeconds + (nowMs() - fetchedAt) / 1000 / together);
  };
  const [frozen, setFrozen] = useState<Map<string, number> | null>(null);
  const parsed = drafts.map(
    d => frozen?.get(issueId(d)) ?? parseDurationToSeconds(d.duration, { daySeconds: targetFor(new Date()) })
  );
  const selected = drafts
    .map((d, i) => ({ ...d, seconds: parsed[i] }))
    .filter(
      (d): d is Draft & { seconds: number } =>
        d.include &&
        !!d.seconds &&
        d.seconds > 0 &&
        d.seconds <= MAX_WORKLOG_SECONDS &&
        status[issueId(d)] !== "done"
    );
  const selectedTotal = selected.reduce((a, d) => a + d.seconds, 0);

  // Something the user changed and didn't log yet: closing asks first (DayReview).
  const [edited, setEdited] = useState(false);
  const unsaved = edited && drafts.some(d => status[issueId(d)] !== "done");
  useEffect(() => onDirty?.(unsaved), [unsaved, onDirty]);
  const patch = (id: string, p: Partial<Draft>) => {
    setEdited(true);
    setDrafts(ds =>
      ds.map(d =>
        issueId(d) === id
          ? { ...d, ...p, touched: d.touched || p.duration !== undefined }
          : d
      )
    );
  };

  /** Snapshot live durations for the confirmation (and the batch). */
  const openConfirm = () => {
    const live = new Map<string, number>();
    for (const d of drafts) {
      const v = d.touched ? null : liveSeconds(issueId(d));
      if (v !== null) live.set(issueId(d), v);
    }
    setFrozen(live);
    setConfirming(true);
  };

  /** Set at once by logAll: the dialog's own close, in the same click, must keep the snapshot. */
  const logging = useRef(false);

  const logAll = async () => {
    // Never on guesses: what the day already holds must be known (the button waits for it too).
    if (!placement.ready) return;
    logging.current = true;
    setConfirming(false);
    setRunning(true);
    // Each timer ends where it was stopped (now if still running), placed by
    // the shared rule: never over a worklog, another timer or a block just
    // placed, never before today's midnight.
    const at = new Date(nowMs());
    const batchKeys = new Set(selected.map(d => issueId(d)));
    const occupied: Occupied[] = placement.occupied.filter(
      o => !(o.timer && batchKeys.has(o.timer))
    );
    const endOf = (id: string): Date => {
      const t = timers.find(x => issueId(x) === id);
      return t?.state === "running" || !t?.pausedAt ? at : new Date(t.pausedAt);
    };
    let ok = 0;
    const latestFirst = [...selected].sort(
      (a, b) => endOf(issueId(b)).getTime() - endOf(issueId(a)).getTime()
    );
    for (const d of latestFirst) {
      let paused: string | null = null;
      const timer = timers.find(t => issueId(t) === issueId(d));
      const endAt = endOf(issueId(d));
      const tracked = timer ? timer.elapsedSeconds + (timer.state === "running" ? Math.max(0, at.getTime() - fetchedAt) / 1000 : 0) : undefined;
      // Run without a pause (stopped, or still running since it started): one piece, over the break too.
      const unbroken =
        !!timer &&
        (timer.unbroken ||
          (timer.state === "running" && !!timer.runningSince && tracked !== undefined &&
            Math.abs((at.getTime() - new Date(timer.runningSince).getTime()) / 1000 - tracked) < 60));
      // Holes cut in it and its time left as it is: logged as its own log would, one worklog per piece.
      const cut = !d.touched && !!timer?.pieces?.length;
      const placed =
        dayKey(endAt) === dayKey(today)
          ? cut
            ? ({ ok: true, start: today, parts: undefined } as const)
            : placeBlock({
              day: today,
              seconds: d.seconds,
              occupied,
              schedule: forDay(today),
              now: at,
              endAt,
              // What the timer tracked up to then: typed over it, the block is not that work.
              tracked,
              unbroken,
            })
          : ({
              ok: false,
              reason: t("ui.dayReview.otherDay"),
              with: [],
            } as const);
      if (!placed.ok) {
        setStatus(s => ({ ...s, [issueId(d)]: "error" }));
        toast.error(`${d.issueKey}: ${placed.reason}`);
        continue;
      }
      setStatus(s => ({ ...s, [issueId(d)]: "saving" }));
      try {
        // A running timer is paused first: its time is the one being logged.
        if (timer?.state === "running") {
          await utils.client.timers.pause.mutate({ issueKey: d.issueKey, connectionId: timer.connectionId });
          paused = issueId(d);
        }
        // Read once it is still: its pieces as they are now.
        const still = cut ? (await utils.timers.list.fetch(undefined, { staleTime: 0 })).find(x => issueId(x) === issueId(d)) : undefined;
        const pieces = still?.pieces?.map(p => ({ start: new Date(p.start), seconds: p.seconds })) ?? [];
        const blocks: Block[] = pieces.length > 0 ? pieces : (placed.parts ?? [{ start: placed.start, seconds: d.seconds }]);
        if (cut && pieces.length === 0) throw new Error(t("server.worklogs.timerLogged", { key: d.issueKey }));
        const seconds = pieces.length > 0 ? pieces.reduce((s, p) => s + p.seconds, 0) : d.seconds;
        await create.mutateAsync({
          issueKey: d.issueKey,
          connectionId: timer?.connectionId,
          seconds,
          started: blocks[0].start.toISOString(),
          comment: d.comment.trim(),
          fromTimer: true,
          parts: blocks.length > 1 ? partsInput(blocks, seconds) : undefined,
          ...(still && pieces.length > 0 ? { timerEpoch: still.epoch } : {}),
          // Run beside others: its default shares of the time together (what is left by those logged).
          ...(timer && timer.overlapSeconds > 0 ? { split: { until: at.toISOString(), shares: [] } } : {}),
        });
        ok++;
        for (const p of blocks) occupied.push({ ...p, label: d.issueKey });
        setStatus(s => ({ ...s, [issueId(d)]: "done" }));
      } catch (e) {
        // Not logged: the timer we paused keeps running as before. Logged with the answer lost,
        // the timer went with the log: none to start again (nor when that can't be read).
        const kept =
          paused === issueId(d) &&
          (await utils.timers.list.fetch(undefined, { staleTime: 0 }).then(
            list => list.some(x => issueId(x) === paused),
            () => false
          ));
        if (kept)
          await utils.client.timers.start
            .mutate({ issueKey: d.issueKey, connectionId: timer?.connectionId, mode: "alongside" })
            .catch(() => undefined);
        setStatus(s => ({ ...s, [issueId(d)]: "error" }));
        toast.error(
          `${d.issueKey}: ${failureText(e)}`
        );
      }
    }
    logging.current = false;
    setRunning(false);
    setFrozen(null);
    invalidate();
    void utils.timers.list.invalidate();
    if (ok > 0) toast.success(t("ui.dayReview.logged", { count: ok, provider }));
  };

  const remaining = Math.max(0, target - logged - selectedTotal);

  return (
    <>
      <SheetHeader className="border-b p-5">
        <span className="mb-1 flex h-10 w-10 items-center justify-center rounded-lg bg-primary-soft text-primary-strong" {...surface("picture")}>
          <Sunset className="h-5 w-5" aria-hidden />
        </span>
        <SheetTitle className="font-display text-title">
          {t("ui.dayReview.title")}
        </SheetTitle>
        <SheetDescription>
          {t("ui.dayReview.description", { provider })}
        </SheetDescription>
      </SheetHeader>

      <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
        <section className="border-b p-5">
          <p className="text-body-sm text-muted-foreground">{t("ui.dayReview.loggedToday")}</p>
          <p className="mt-1 font-display text-title tabular">
            {formatDurationLong(logged)}
          </p>
          <GoalProgress
            className="mt-3"
            totalSeconds={logged}
            targetSeconds={target}
            pending
          />
        </section>

        <section className="border-b p-5">
          <SectionLabel as="h3" className="mb-3 px-0">
            {t("ui.dayReview.toLog")}
          </SectionLabel>
          {drafts.length === 0 ? (
            <p className="text-body-sm text-muted-foreground">
              {t("ui.dayReview.noTimers")}
            </p>
          ) : (
            <ul className="grid gap-2">
              {drafts.map((d, i) => {
                const st = status[issueId(d)] ?? "idle";
                const bad =
                  d.include &&
                  (!parsed[i] ||
                    (parsed[i] ?? 0) <= 0 ||
                    (parsed[i] ?? 0) > MAX_WORKLOG_SECONDS);
                return (
                  <li
                    key={issueId(d)}
                    className={cn(
                      "grid min-w-0 gap-2 rounded-lg border p-3 transition-opacity",
                      (!d.include || st === "done") && "opacity-60"
                    )}
                    {...surface("card")}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={d.include}
                        disabled={running || st === "done"}
                        onCheckedChange={v =>
                          patch(issueId(d), { include: v === true })
                        }
                        aria-label={t("ui.dayReview.include", { key: d.issueKey })}
                      />
                      <span className="font-medium">{d.issueKey}</span>
                      <span className="min-w-0 flex-1 truncate text-body-sm text-muted-foreground">
                        {summaries.get(issueId(d)) ?? projectOf(d.issueKey)}
                      </span>
                      <RowBadge status={st} />
                    </div>
                    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2">
                      <Input
                        value={d.duration}
                        onChange={e =>
                          patch(issueId(d), { duration: e.target.value })
                        }
                        disabled={running || st === "done"}
                        aria-invalid={bad}
                        aria-label={t("ui.dayReview.durationOf", { key: d.issueKey })}
                        className="h-8 tabular"
                      />
                      <Input
                        value={d.comment}
                        onChange={e =>
                          patch(issueId(d), { comment: e.target.value })
                        }
                        disabled={running || st === "done"}
                        placeholder={t("ui.dayReview.commentPlaceholder")}
                        aria-label={t("ui.dayReview.commentOf", { key: d.issueKey })}
                        className="h-8"
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="p-5">
          <SectionLabel as="h3" className="mb-3 px-0">
            {t("ui.dayReview.gaps")}
          </SectionLabel>
          {breakMove && <BreakSuggestion day={today} move={breakMove} className="mb-3" />}
          {gaps.length === 0 ? (
            <p className="text-body-sm text-muted-foreground">
              {target === 0
                ? t("ui.dayReview.notWorkday")
                : t("ui.dayReview.noGaps")}
            </p>
          ) : (
            <>
            {/* The day's hours as a strip, its gaps where they fall: seen at a glance; the list below logs them. */}
            {(() => {
              const hours = forDay(today)[weekdayIndex(today)];
              const from = minutesOf(hours.start);
              const span = Math.max(1, minutesOf(hours.end) - from);
              const total = gaps.reduce((sum, g) => sum + g.seconds, 0);
              return (
                <div className="mb-3 grid gap-1">
                  <p className="text-body-sm">{t("ui.dayReview.gapsTotal", { count: gaps.length, duration: formatDuration(total) })}</p>
                  <div aria-hidden className="relative h-3 overflow-hidden rounded-full bg-primary-soft/60">
                    {gaps.map(g => {
                      const at = g.start.getHours() * 60 + g.start.getMinutes() - from;
                      return <span key={g.start.getTime()} className="stripes-idle absolute inset-y-0 rounded-sm" style={{ left: `${Math.max(0, (at / span) * 100)}%`, width: `${Math.max(1, (g.seconds / 60 / span) * 100)}%` }} />;
                    })}
                  </div>
                  <div aria-hidden className="flex justify-between text-caption text-muted-foreground tabular">
                    <span>{hours.start}</span>
                    <span>{hours.end}</span>
                  </div>
                </div>
              );
            })()}
            <ul className="hairlines-y">
              {gaps.map(g => (
                <li
                  key={g.start.getTime()}
                  className="flex items-center gap-3 py-2.5"
                >
                  <span className="stripes-idle h-8 w-1.5 shrink-0 rounded-full" {...surface("glass")} />
                  <span className="text-body-sm tabular">
                    {timeOfDay(g.start)} –{" "}
                    {timeOfDay(
                      new Date(g.start.getTime() + g.seconds * 1000)
                    )}
                  </span>
                  <span className="text-body-sm text-muted-foreground">
                    {formatDuration(g.seconds)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    // Named by its span: several "Log" buttons are told apart by ear too.
                    aria-label={t("ui.dayReview.logSpan", { from: timeOfDay(g.start), to: timeOfDay(new Date(g.start.getTime() + g.seconds * 1000)) })}
                    onClick={() =>
                      logSpan(g.start, roundToMinute(g.seconds))
                    }
                  >
                    <Plus className="h-4 w-4" /> {t("ui.dayReview.log")}
                  </Button>
                </li>
              ))}
            </ul>
            </>
          )}
        </section>
      </div>

      {placement.error && (
        <ErrorState
          className="border-t py-4"
          title={t("ui.dayReview.placementFailed")}
          message={t("ui.dayReview.placementFailedHint")}
          onRetry={placement.retry}
        />
      )}

      <SheetFooter className="flex-row flex-wrap items-center gap-3 border-t p-5">
        <p className="mr-auto min-w-0 text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
          {selected.length > 0
            ? t("ui.dayReview.summary", {
                duration: formatDurationLong(selectedTotal),
                count: selected.length,
              })
            : t("ui.dayReview.nothingSelected")}
          {remaining > 0 && selected.length > 0 && (
            <span className="block text-caption">
              {t("ui.dayReview.remaining", { duration: formatDurationLong(remaining) })}
            </span>
          )}
        </p>
        <Button
          disabled={selected.length === 0 || running || !placement.ready}
          onClick={openConfirm}
        >
          {running ? (
            <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
          ) : (
            <Check className="h-4 w-4" />
          )}
          {selected.length > 0
            ? t("ui.dayReview.logNToJira", { count: selected.length, provider })
            : t("ui.dayReview.logToJira", { provider })}
        </Button>
      </SheetFooter>

      <AlertDialog
        open={confirming}
        onOpenChange={o => {
          setConfirming(o);
          // Cancelled: the live values again. Confirmed: the snapshot stands for the save
          // (this runs in the same click as logAll, before "running" is drawn).
          if (!o && !logging.current) setFrozen(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("ui.dayReview.confirmTitle", { provider })}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>
                <p>
                  {t("ui.dayReview.confirmBody", {
                    count: selected.length,
                    duration: formatDurationLong(selectedTotal),
                  })}
                </p>
                <ul className="mt-2 grid gap-1">
                  {selected.map(d => (
                    <li key={issueId(d)} className="flex min-w-0 justify-between gap-3 [overflow-wrap:anywhere]">
                      <span className="min-w-0 font-medium text-foreground">
                        {d.issueKey}
                      </span>
                      <span className="shrink-0 tabular">
                        {formatDurationLong(d.seconds)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void logAll()}>
              {t("ui.dayReview.log")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function RowBadge({ status }: { status: RowStatus }) {
  if (status === "saving")
    return (
      <Loader2
        className="h-4 w-4 text-muted-foreground motion-safe:animate-spin"
        aria-label={t("ui.dayReview.saving")}
      />
    );
  if (status === "done")
    return <Check className="h-4 w-4 text-success" aria-label={t("ui.dayReview.done")} />;
  if (status === "error")
    return (
      <TriangleAlert className="h-4 w-4 text-danger" aria-label={t("ui.dayReview.error")} />
    );
  return <Clock className="h-4 w-4 text-muted-foreground" aria-hidden />;
}
