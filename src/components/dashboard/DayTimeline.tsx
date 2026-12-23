import { timeOfDay } from "@/lib/dates";
import {
  formatDuration,
  formatDurationLong,
  wallHours,
  type TimeSpan,
} from "@contracts/time";
import {
  breakSpans,
  workBounds,
  type WorkDay,
  type WorkSchedule,
} from "@contracts/workSchedule";
import { DayHoursHandles } from "./DayHoursEditor";
import type { EditAxis } from "./useDayHoursEdit";
import { projectOf, type ProjectColor } from "@/lib/projectColors";
import { realSeconds } from "@contracts/placement";
import { bandClip, bandOutline, bandsOf, isWhole } from "./timelineBands";
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { issueId, issuePath } from "@/lib/issues";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { surface } from "@/components/app/surface";
import { flowControlProps } from "@/lib/workspace/instrumentation";
import { Play } from "lucide-react";
import { quickStart } from "@/lib/quickStart";
import type { PlannedEntry } from "@contracts/planned";
import { plannedKindLabel, plannedSlicesForDay } from "@/lib/planned";
import { PlannedEntryRow } from "@/components/PlannedEntryRow";
import { Disclosure } from "@/components/app/Disclosure";

export type TimelineEntry = {
  id: string;
  issueKey: string;
  connectionId?: number | null;
  /** The issue's id on its tracker: the stable link to it. */
  remoteId?: string;
  summary?: string;
  start: Date;
  seconds: number;
  /** In-progress entry (running timer): drawn hatched */
  live?: boolean;
  /** A stopped timer not logged yet: hatched and still, a tap logs it */
  pending?: boolean;
};

/** A label is drawn where this much width (px) holds a few letters of the key, and a line's height. */
const LABEL_MIN_PX = 56;
const LINE_PX = 20;

/** Gaps shorter than this between two entries are not drawn as pauses. */
const MIN_PAUSE_MS = 10 * 60_000;

type Span = { id: string; left: number; width: number };

const endOf = (s: TimeSpan) => new Date(s.start.getTime() + s.seconds * 1000);

/**
 * One day on an hour axis (reference: Dribbble time tracker): each worklog
 * is a tall soft block with a strong edge, and a thin coloured track runs
 * underneath. With a work schedule, off-hours are dimmed, breaks are grey
 * stripes and the working time not yet logged is drawn as dashed holes to
 * fill (`missing`); without one, pauses between entries are grey stripes.
 */
export function DayTimeline({
  day,
  entries,
  colorOf,
  schedule,
  missing = [],
  onGap,
  openHole,
  floor,
  todoSpans = [],
  liveControls,
  liveControlsFor,
  liveRow = false,
  plannedEntries = [],
  onEditPlanned,
  onPending,
  onLive,
  openLive,
  readOnly = false,
  hoursEdit,
}: {
  day: Date;
  entries: TimelineEntry[];
  colorOf: (project: string) => ProjectColor;
  /** Schedule in force on `day` */
  schedule?: WorkSchedule;
  /** Working time not logged yet (holes to fill) */
  missing?: TimeSpan[];
  onGap?: (gap: TimeSpan) => void;
  /** The hole reaching now: a Play on it starts a timer (asked from its start or from now). */
  openHole?: TimeSpan | null;
  /**
   * Standing on the entries' baseline at the bar's left end, in front of them
   * (a module's scene: its shadow falls on them; clicks pass through).
   */
  floor?: ReactNode;
  /** TODO time that day: a thin strip over the blocks, never one of them (it is not logged time). */
  todoSpans?: { start: Date; end: Date; linked: boolean; label: string }[];
  /** Pause and stop, on the running block's end (where "now" is). */
  liveControls?: ReactNode;
  /** The entry (id) the Pause / Stop act on: they sit on its end. Else the first running one. */
  liveControlsFor?: string;
  /** Keeps the Pause / Stop row's room over the band while no timer runs: the band never moves as one starts or stops. */
  liveRow?: boolean;
  /** Future intentions: drawn beside logged entries, never counted with them. */
  plannedEntries?: PlannedEntry[];
  onEditPlanned?: (entry: PlannedEntry) => void;
  /** A stopped timer's block: log it (the same dialog as at its stop). */
  onPending?: (entry: TimelineEntry) => void;
  /** A running timer's block: its panel, on the control pressed (open its issue, its controls, its holes). */
  onLive?: (entry: TimelineEntry, el: HTMLElement) => void;
  /** The running timer (issueId) whose panel is open. */
  openLive?: string | null;
  /** Someone else's day (team report): its blocks open nothing (their issues aren't the viewer's). */
  readOnly?: boolean;
  /**
   * The day's hours being edited (`schedule` already holds the draft): the
   * axis stays fixed, everything else is still, and the handles go on top.
   */
  hoursEdit?: { draft: WorkDay; onChange: (d: WorkDay) => void; axis: EditAxis; onSubmit: () => void };
}) {
  // The track's size: labels go where the key fits.
  const trackRef = useRef<HTMLDivElement>(null);
  const [track, setTrack] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const seen = new ResizeObserver(([entry]) => setTrack({ w: entry.contentRect.width, h: entry.contentRect.height }));
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  const dayStart = day.getTime();
  const sorted = [...entries].sort(
    (a, b) => a.start.getTime() - b.start.getTime()
  );
  const planned = plannedSlicesForDay(plannedEntries, day);
  // Clock hours, not elapsed ones: DST days keep 9:00 at 9. TODO and planned time widen the axis too.
  const hours = [
    ...sorted.flatMap(e => {
      const s = wallHours(e.start.getTime(), dayStart);
      return [s, s + e.seconds / 3600];
    }),
    ...todoSpans.flatMap(s => [wallHours(Math.max(dayStart, s.start.getTime()), dayStart), wallHours(s.end.getTime(), dayStart)]),
    ...planned.flatMap(p => [wallHours(p.startsAt.getTime(), dayStart), wallHours(p.endsAt.getTime(), dayStart)]),
  ];
  const work = schedule ? workBounds(day, schedule) : null;
  // The axis spans the working day (8–18 without one), widened to the entries.
  const workFrom = work ? wallHours(work.start.getTime(), dayStart) : 8;
  const workTo = work ? wallHours(work.end.getTime(), dayStart) : 18;
  // While editing the hours the axis holds still (room around the day to drag its edges).
  const first = hoursEdit ? Math.min(hoursEdit.axis.first, Math.max(0, Math.floor(Math.min(...hours)))) : Math.max(0, Math.floor(Math.min(...hours, workFrom)));
  const last = hoursEdit ? Math.max(hoursEdit.axis.last, Math.min(24, Math.ceil(Math.max(...hours)))) : Math.min(24, Math.ceil(Math.max(...hours, workTo)));
  const span = last - first;
  const ticks = Array.from({ length: span + 1 }, (_, i) => first + i);
  const pos = (ms: number) => ((wallHours(ms, dayStart) - first) / span) * 100;

  // Time done in parallel is one band: an entry alone fills the height, entries at the same time share it
  // for just that stretch (a stepped shape each, timelineBands). A very short one is widened to stay visible.
  const blocks = bandsOf(sorted, { minMs: 0.008 * span * 3_600_000 }).map(band => {
    const e = band.item;
    const left = Math.max(0, pos(band.from));
    const width = Math.max(0, Math.min(100, pos(band.to)) - left);
    const whole = isWhole(band);
    const length = band.to - band.from || 1;
    // The label goes in the widest rectangle of the shape (a whole entry: all of it) where the key fits,
    // truncated: wide enough for a few letters, tall enough for a line. Unmeasured yet: by share.
    const runs = band.parts.flatMap((p, i) =>
      band.parts.slice(i).map((q, k) => {
        const run = band.parts.slice(i, i + k + 1);
        const top = Math.max(...run.map(r => r.top));
        return { from: p.from, to: q.to, top, low: Math.min(...run.map(r => r.bottom)) - top };
      })
    );
    const bandPx = track.h - 36;
    const fits = (r: (typeof runs)[number]) => {
      const share = width * ((r.to - r.from) / length);
      return track.w > 0 ? (share / 100) * track.w >= LABEL_MIN_PX && r.low * bandPx >= LINE_PX : share > 7 && r.low >= 0.15;
    };
    const longest = runs.filter(fits).sort((a, b) => b.to - b.from - (a.to - a.from))[0];
    const label = longest && {
      x0: ((longest.from - band.from) / length) * 100,
      x1: ((longest.to - band.from) / length) * 100,
      top: longest.top,
    };
    return {
      ...e,
      left,
      width,
      color: colorOf(projectOf(e.issueKey)),
      whole,
      tone: band.tone,
      parts: band.parts,
      label,
      // Stepped: its own shape, the same 2 px gap on every side next to another, its steps rounded small.
      clip: whole ? undefined : bandClip(band, { radius: "var(--radius-md)", inner: "var(--radius-sm)", gapX: "2px", gapY: "2px" }),
      // The track under it stacks the same way, square and only parted sideways (too thin for more).
      stripClip: whole ? undefined : bandClip(band, { radius: "0px", inner: "0px", gapX: "2px", gapY: "0px" }),
      outline: whole ? undefined : bandOutline(band),
    };
  });

  // A pause is a stretch covered by no entry: compare with the furthest end so
  // far, not just the previous entry (a long block may span several others).
  // With a working day, breaks and holes say it all: no derived pauses.
  const pauses: Span[] = [];
  let coveredUntil = -Infinity;
  sorted.forEach((e, i) => {
    const start = e.start.getTime();
    if (!work && i > 0 && start - coveredUntil >= MIN_PAUSE_MS) {
      pauses.push({
        id: `p${i}`,
        left: pos(coveredUntil),
        width: pos(start) - pos(coveredUntil),
      });
    }
    coveredUntil = Math.max(coveredUntil, start + e.seconds * 1000);
  });

  const spanOf = (s: TimeSpan) => {
    const left = Math.max(0, pos(s.start.getTime()));
    return { left, width: Math.max(0, Math.min(100, pos(endOf(s).getTime())) - left) };
  };
  const breaks = schedule ? breakSpans(day, schedule).map(b => ({ ...b, ...spanOf(b) })) : [];
  // A hole ending where a timer's stripes begin keeps its size: widened, it would show through them (and they take the press there).
  const stripesFrom = sorted.filter(e => e.live || e.pending).map(e => e.start.getTime());
  const holes = missing.map(g => ({ ...g, ...spanOf(g), wide: !stripesFrom.some(at => Math.abs(at - endOf(g).getTime()) < 60_000) }));
  const offHours = work
    ? [
        { id: "before", left: 0, width: Math.max(0, pos(work.start.getTime())) },
        {
          id: "after",
          left: pos(work.end.getTime()),
          width: Math.max(0, 100 - pos(work.end.getTime())),
        },
      ]
    : [];
  const missingTotal = missing.reduce((a, g) => a + g.seconds, 0);
  // Work in parallel: what was logged against how long the day took.
  // Stopped timers are tracked, not logged: never counted with the worklogs.
  const counted = entries.filter(e => !e.pending);
  const logged = counted.reduce((a, e) => a + e.seconds, 0);
  const clock_ = realSeconds(counted);
  const pendingEntries = sorted.filter(e => e.pending);
  // A timer in several pieces (holes cut in it, a break): only its last one is widened to a 24 px tap, into the
  // time after it. The others keep their size, or they would cover the hole beside them; they open the same thing.
  const lastPiece = new Map<string, string>();
  for (const e of sorted.filter(x => x.live || x.pending)) lastPiece.set(issueId(e), e.id);
  const widened = (e: TimelineEntry) => lastPiece.get(issueId(e)) === e.id;
  // One row per running timer, whatever the pieces its holes make: its first start, its time in all.
  const liveRows = new Map<string, TimelineEntry>();
  for (const e of sorted.filter(x => x.live)) {
    const first = liveRows.get(issueId(e));
    liveRows.set(issueId(e), first ? { ...first, seconds: first.seconds + e.seconds } : e);
  }
  const liveControl = (e: TimelineEntry) => ({
    type: "button" as const,
    "data-live-timer": issueId(e),
    "aria-haspopup": "dialog" as const,
    "aria-expanded": openLive === issueId(e),
    onClick: (ev: MouseEvent<HTMLElement>) => onLive?.(e, ev.currentTarget),
    ...flowControlProps("dashboard.timeline.timerOpen"),
  });
  const liveLabel = (e: TimelineEntry) => t("views.dashboard.timeline.liveLabel", { key: e.issueKey, time: timeOfDay(e.start), duration: formatDurationLong(Math.round(e.seconds / 60) * 60) });

  // The running timer's Pause / Stop, just over the band at its end: never over a shape. Unless that end is in the
  // axis' first stretch (just past midnight): there they open rightwards from its start.
  const liveBlock = liveControls ? (blocks.find(b => b.live && b.id === liveControlsFor) ?? blocks.find(b => b.live)) : undefined;

  return (
    <figure className="m-0">
      {(liveBlock || liveRow) && (
        // As tall as the controls (compact: 1.75 rem and their border), with or without them.
        <div className="mb-1 flex h-8 items-end">
          {liveBlock && (
          <div
            data-above-modules
            {...surface("control")}
            className="rounded-md border bg-card"
            style={
              liveBlock.left + liveBlock.width < 8
                ? { marginLeft: `${liveBlock.left}%` }
                : { marginLeft: `${liveBlock.left + liveBlock.width}%`, transform: "translateX(-100%)" }
            }
          >
            {liveControls}
          </div>
          )}
        </div>
      )}
      <div className="relative">
      {/* isolate: the blocks and a module on the perch stack inside the timeline, so the sticky page header stays over them. */}
      {/* While the hours are edited it is still (inert): only the handles above it move. */}
      <div
        ref={trackRef}
        {...surface("ground")}
        inert={hoursEdit ? true : undefined}
        className={cn("relative isolate h-56 overflow-hidden rounded-lg bg-muted/30", hoursEdit && "[&_a]:opacity-50 [&_button]:opacity-50")}
      >
        {ticks.slice(1, -1).map(h => (
          <div
            key={h}
            aria-hidden
            className="absolute inset-y-0 border-l border-border/70"
            style={{ left: `${((h - first) / span) * 100}%` }}
          />
        ))}
        {offHours.map(o => (
          <div
            key={o.id}
            aria-hidden
            className="absolute inset-y-0 bg-muted/70"
            style={{ left: `${o.left}%`, width: `${o.width}%` }}
          />
        ))}
        {[...pauses, ...breaks.map(b => ({ ...b, id: `b${b.start.getTime()}` }))].map(p => (
          <div
            key={p.id}
            aria-hidden
            className="stripes-idle absolute bottom-6 top-3 flex justify-center rounded-md opacity-80"
            // A pixel clear of the hour lines on both sides: a line on its rounded edge read as a notch.
            style={{ left: `calc(${p.left}% + 1px)`, width: `calc(${p.width}% - 2px)` }}
          >
            {p.id.startsWith("b") && p.width > 6 && (
              <span className="pt-1.5 text-caption text-muted-foreground">
                {t("views.dashboard.timeline.break")}
              </span>
            )}
          </div>
        ))}
        {holes.map(g => (
          <button
            key={g.start.getTime()}
            type="button"
            // Dashed and half see-through: no shadow of its own (it would show as a box).
            {...surface("glass")}
            disabled={!onGap}
            onClick={() => onGap?.(g)}
            {...flowControlProps("dashboard.timeline.gap")}
            title={t("views.dashboard.timeline.holeTitle", { from: timeOfDay(g.start), to: timeOfDay(endOf(g)), duration: formatDurationLong(g.seconds) })}
            aria-label={t("views.dashboard.timeline.holeLabel", { from: timeOfDay(g.start), to: timeOfDay(endOf(g)), duration: formatDurationLong(g.seconds) })}
            className={cn(
              "absolute bottom-6 top-3 z-10 flex items-start justify-center overflow-hidden rounded-md border-2 border-dashed border-primary-strong/35 bg-primary-soft/50 outline-clear transition-colors hover:border-primary-strong/70 hover:bg-primary-soft focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
              g.wide && "min-w-target"
            )}
            // A short hole still takes a 24 px tap (min-w-target: WCAG 2.2 target size).
            style={{ left: `${g.left}%`, width: `${g.width}%` }}
          >
            {g.width > 7 && (
              <span className="truncate px-1.5 pt-1.5 text-caption font-medium text-primary-strong">
                {formatDuration(g.seconds)}
              </span>
            )}
          </button>
        ))}
        {planned.map(p => {
          const left = Math.max(0, pos(p.startsAt.getTime()));
          const width = Math.max(0.8, Math.min(100, pos(p.endsAt.getTime())) - left);
          const label = `${plannedKindLabel(p.entry.kind)} · ${t("ui.planned.status")} · ${formatDurationLong(p.seconds)}${p.entry.issueKey ? ` · ${p.entry.issueKey}` : ""}`;
          return (
            <button
              key={p.entry.id}
              type="button"
              {...surface("glass")}
              disabled={!onEditPlanned}
              onClick={() => onEditPlanned?.(p.entry)}
              {...flowControlProps("dashboard.timeline.plannedEdit")}
              title={label}
              aria-label={label}
              className={cn(
                "absolute bottom-6 top-3 z-[5] flex min-w-target items-start justify-center overflow-hidden rounded-md outline-clear transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
                p.entry.kind === "vacation"
                  ? "border border-primary-strong/20 bg-primary-soft/80 text-primary-strong"
                  : "border-2 border-dashed border-foreground/35 bg-card/75 text-foreground/75 hover:border-primary-strong/60 hover:bg-primary-soft/50"
              )}
              style={{ left: `${left}%`, width: `${width}%` }}
            >
              {width > 10 && (
                <span className="truncate px-1.5 pt-1.5 text-caption font-medium">
                  {p.entry.kind === "vacation" ? plannedKindLabel(p.entry.kind) : p.entry.issueKey ?? plannedKindLabel(p.entry.kind)}
                </span>
              )}
            </button>
          );
        })}
        {openHole && (() => {
          const h = spanOf(openHole);
          return (
            <button
              type="button"
              {...surface("control")}
              onClick={() => quickStart.set(true)}
              aria-label={t("views.dashboard.timeline.playHole", { from: timeOfDay(openHole.start) })}
              title={t("views.dashboard.timeline.playHole", { from: timeOfDay(openHole.start) })}
              // Above a module drawn on the track (the tree), and its clicks never the module's (modules/hit.ts).
              data-above-modules
              className="absolute bottom-7 z-30 flex size-target items-center justify-center rounded-full border bg-card text-primary-strong outline-clear transition-colors hover:bg-primary-soft focus-visible:ring-2 focus-visible:ring-ring"
              // At the hole's right end (its size, 24 px, inside it), but never so near either edge of the track
              // that its clip cuts the button (a narrow hole at the start of the day, 3 Nov) or its shadow (a hole
              // running to the end of the day): the reserved shadow room stays free on both sides.
              style={{ left: `clamp(var(--surface-room), calc(${h.left + h.width}% - 26px), calc(100% - var(--spacing-target) - var(--surface-room)))` }}
            >
              <Play className="h-3 w-3 fill-current" aria-hidden />
            </button>
          );
        })()}
        {blocks.map(b => {
          // Every block spans the whole band; a stepped one is clipped to its shape (clicks too).
          // A whole one is pulled in a pixel each side, as a stepped one's shape is: 2 px between any two.
          const style: CSSProperties = b.clip
            ? { left: `${b.left}%`, width: `${b.width}%`, clipPath: b.clip }
            : { left: `calc(${b.left}% + 1px)`, width: `calc(${b.width}% - 2px)` };
          const title = `${b.issueKey} · ${formatDurationLong(b.seconds)}${b.summary ? ` · ${b.summary}` : ""}`;
          const edge = cn("shrink-0 rounded-l-md", b.live ? "bg-chart-focus" : b.color.fill);
          // The second tone of two neighbours: a shade deeper (the stripes of a timer turn the other way instead).
          const shade = b.tone === 1 && !b.live && !b.pending && <span aria-hidden className="absolute inset-0 rounded-md bg-foreground/5" />;
          const body = b.whole ? (
            <>
              {shade}
              <span className={cn("relative h-full w-[18%] min-w-1.5 max-w-6", edge)} />
              {b.label && (
                <span className="relative min-w-0 truncate px-2 pt-1.5 text-caption font-medium text-foreground/80">
                  {b.issueKey}
                </span>
              )}
            </>
          ) : (
            <>
              {shade}
              {/* The strong edge on its start, as tall as the shape is there. */}
              <span className={cn("absolute inset-y-0 left-0 w-[18%] min-w-1.5 max-w-6", edge)} />
              {b.label && (
                <span
                  className="absolute truncate px-2 pt-1.5 text-caption font-medium text-foreground/80"
                  // Along the longest stretch of its top edge, clear of the strong edge at its start.
                  style={{
                    left: `max(${b.label.x0}%, clamp(0.375rem, 18%, 1.5rem))`,
                    right: `${100 - b.label.x1}%`,
                    top: b.label.top > 0 ? `calc(${b.label.top * 100}% + 1px)` : 0,
                  }}
                >
                  {b.issueKey}
                </span>
              )}
            </>
          );
          // A stepped shape clips the ring of a focused control away: its outline drawn inside it instead.
          const ring = b.outline && (
            <svg aria-hidden className="pointer-events-none absolute inset-0 hidden size-full group-focus-visible:block" viewBox="0 0 100 100" preserveAspectRatio="none">
              <polygon points={b.outline} fill="none" className="stroke-ring" strokeWidth={6} vectorEffect="non-scaling-stroke" />
            </svg>
          );
          // The running one is see-through stripes: glass, no shadow (it would show through).
          // A press opens its panel: the issue, its controls, the holes cut in it.
          if (b.live && onLive && !readOnly)
            return (
              <button
                key={b.id}
                {...liveControl(b)}
                title={title}
                aria-label={liveLabel(b)}
                {...surface("glass")}
                className={cn(
                  "stripes-pending stripes-live group absolute bottom-6 top-3 z-10 flex rounded-md text-left outline-clear transition-[filter] hover:brightness-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
                  b.tone === 1 && "stripes-flip",
                  b.whole && widened(b) && "min-w-target"
                )}
                style={style}
              >
                {body}
                {ring}
              </button>
            );
          if (b.live)
            return (
              <div
                key={b.id}
                title={title}
                {...surface("glass")}
                className={cn("stripes-pending stripes-live absolute bottom-6 top-3 flex rounded-md", b.tone === 1 && "stripes-flip")}
                style={style}
              >
                {body}
              </div>
            );
          // A stopped timer: the same stripes, still (tracked, not logged yet); a tap logs it.
          if (b.pending) {
            const label = t("views.dashboard.timeline.pendingLabel", { key: b.issueKey, duration: formatDurationLong(b.seconds) });
            return (
              <button
                key={b.id}
                type="button"
                title={`${title}${t("views.dashboard.timeline.toLog")}`}
                aria-label={label}
                disabled={!onPending}
                data-workspace-control="dashboard.timeline.pendingLog"
                onClick={() => onPending?.(b)}
                {...surface("glass")}
                className={cn(
                  b.tone === 1 && "stripes-flip",
                  "stripes-pending group absolute bottom-6 top-3 z-10 flex rounded-md text-left outline-clear transition-[filter] hover:brightness-[0.96] focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
                  // A short one still takes a 24 px tap, unless it shares the band: a wider box would cover the parts
                  // beside it (on a phone the rows under the timeline are its tap).
                  b.whole && widened(b) && "min-w-target"
                )}
                style={style}
              >
                {body}
                {ring}
              </button>
            );
          }
          // A stepped block casts no box shadow (it would be its box's, not its shape's).
          const blockSurface = b.whole ? surface("bar") : surface("glass");
          if (readOnly)
            return (
              <div
                key={b.id}
                role="img"
                title={title}
                aria-label={`${t("views.dashboard.timeline.entry", { key: b.issueKey, time: timeOfDay(b.start), duration: formatDurationLong(b.seconds) })}${b.summary ? ` · ${b.summary}` : ""}`}
                {...blockSurface}
                className={cn("absolute bottom-6 top-3 z-10 flex rounded-md", b.color.solid)}
                style={style}
              >
                {body}
              </div>
            );
          // A logged slice opens its issue.
          return (
            <Link
              key={b.id}
              to={issuePath({ key: b.issueKey, connectionId: b.connectionId, remoteId: b.remoteId })}
              title={title}
              aria-label={`${t("views.dashboard.timeline.entry", { key: b.issueKey, time: timeOfDay(b.start), duration: formatDurationLong(b.seconds) })}${b.summary ? ` · ${b.summary}` : ""}`}
              {...blockSurface}
              {...flowControlProps("dashboard.timeline.issueOpen")}
              className={cn(
                "group absolute bottom-6 top-3 z-10 flex rounded-md outline-clear transition-[filter] hover:brightness-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
                b.color.solid
              )}
              style={style}
            >
              {body}
              {ring}
            </Link>
          );
        })}
        {todoSpans.length > 0 && (
          <div className="absolute inset-x-0 top-0.5 h-1.5">
            {todoSpans.map(s => {
              const left = Math.max(0, pos(s.start.getTime()));
              const width = Math.max(0.4, Math.min(100, pos(s.end.getTime())) - left);
              return (
                <span
                  key={s.start.getTime()}
                  title={t(s.linked ? "views.dashboard.timeline.todoLinked" : "views.dashboard.timeline.todoGap", { text: s.label, duration: formatDurationLong((s.end.getTime() - s.start.getTime()) / 1000) })}
                  className={cn("absolute inset-y-0 rounded-sm", s.linked ? "bg-foreground/35" : "border border-dashed border-primary-strong/70")}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
              );
            })}
          </div>
        )}
        <div className="absolute inset-x-0 bottom-2 h-2">
          {[...pauses, ...breaks.map(b => ({ ...b, id: `b${b.start.getTime()}` }))].map(p => (
            <span
              key={p.id}
              aria-hidden
              className="absolute inset-y-0 rounded-sm bg-chart-break/70"
              style={{ left: `calc(${p.left}% + 1px)`, width: `calc(${p.width}% - 2px)` }}
            />
          ))}
          {blocks.map(b => (
            <span
              key={b.id}
              aria-hidden
              {...(b.live || b.pending ? surface("glass") : surface("bar"))}
              className={cn(
                "absolute inset-y-0 rounded-sm",
                b.live ? "stripes-pending stripes-live" : b.pending ? "stripes-pending" : b.color.fill,
                b.tone === 1 && (b.live || b.pending) && "stripes-flip"
              )}
              // Stacked as on the band above it.
              style={
                b.stripClip
                  ? { left: `${b.left}%`, width: `${b.width}%`, clipPath: b.stripClip }
                  : { left: `calc(${b.left}% + 1px)`, width: `calc(${b.width}% - 2px)` }
              }
            />
          ))}
        </div>
        {floor && (
          <div className="pointer-events-none absolute bottom-6 left-0 top-0 z-20 w-64 max-w-[50%]">
            {floor}
          </div>
        )}
        {entries.length === 0 && holes.length === 0 && planned.length === 0 && (
          <p className="absolute inset-0 flex items-center justify-center text-body-sm text-muted-foreground">
            {schedule && !work
              ? t("views.dashboard.timeline.dayOff")
              : t("views.dashboard.timeline.empty")}
          </p>
        )}
      </div>
      {hoursEdit && <DayHoursHandles draft={hoursEdit.draft} onChange={hoursEdit.onChange} axis={{ first, last }} onSubmit={hoursEdit.onSubmit} />}
      </div>
      <div
        aria-hidden
        className="relative mt-3 h-5 text-body-sm text-muted-foreground tabular"
      >
        {ticks.map((h, i) =>
          i % (span > 12 ? 2 : 1) === 0 ? (
            <span
              key={h}
              className={cn(
                "absolute -translate-x-1/2",
                i === 0 && "translate-x-0",
                i === span && "-translate-x-full",
                i % 3 !== 0 && "max-sm:hidden"
              )}
              style={{ left: `${((h - first) / span) * 100}%` }}
            >
              {h}
              <span className="max-sm:hidden">:00</span>
            </span>
          ) : null
        )}
      </div>
      {clock_ < logged && (
        <p className="mt-2 text-body-sm text-muted-foreground">
          {t("views.dashboard.timeline.parallel", { logged: formatDurationLong(logged), clock: formatDurationLong(clock_) })}
        </p>
      )}
      {missing.length > 0 && (
        <p className="mt-2 text-body-sm text-muted-foreground">
          {t("views.dashboard.timeline.missing")}{" "}
          <span className="font-semibold text-foreground tabular">
            {formatDurationLong(missingTotal)}
          </span>{" "}
          {t("views.dashboard.timeline.inGaps", { count: missing.length })}
          {onGap && t("views.dashboard.timeline.tapGap")}
        </p>
      )}
      {/* On a phone a short hole is a sliver: each one as a row big enough to tap, the same action. */}
      {onGap && holes.length > 0 && (
        <ul className="mt-2 grid gap-1.5 sm:hidden">
          {holes.map(g => (
            <li key={g.start.getTime()}>
              <button
                type="button"
                {...surface("glass")}
                onClick={() => onGap(g)}
                {...flowControlProps("dashboard.timeline.gap")}
                className="flex min-h-touch w-full items-center justify-between gap-3 rounded-lg border-2 border-dashed border-primary-strong/35 bg-primary-soft/50 [--bw:2px] [--h:var(--spacing-touch)] pad-optical text-body-sm outline-clear transition-colors hover:bg-primary-soft focus-visible:ring-2 focus-visible:ring-ring"
              >
                {/* Named in words; the short form shown is for the eye (a label must contain what is shown). */}
                <span className="sr-only">
                  {t("views.dashboard.timeline.holeLabel", { from: timeOfDay(g.start), to: timeOfDay(endOf(g)), duration: formatDurationLong(g.seconds) })}
                </span>
                <span aria-hidden className="tabular">
                  {timeOfDay(g.start)}–{timeOfDay(endOf(g))}
                </span>
                <span aria-hidden className="font-medium text-primary-strong tabular">{formatDuration(g.seconds)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {/* The running timers, as rows big enough to tap on a phone: the same panel as their blocks. */}
      {onLive && !readOnly && liveRows.size > 0 && (
        <ul className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-1.5 sm:hidden" aria-label={t("views.dashboard.timeline.liveList")}>
          {[...liveRows].map(([timer, e]) => (
            <li key={timer} className="min-w-0">
              <button
                {...liveControl(e)}
                {...surface("glass")}
                className="stripes-pending stripes-live flex min-h-touch w-full min-w-0 items-center justify-between gap-3 rounded-lg [--h:var(--spacing-touch)] pad-optical text-body-sm outline-clear focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="sr-only">{liveLabel(e)}</span>
                <span aria-hidden className="min-w-0 truncate font-medium">{e.issueKey}</span>
                <span aria-hidden className="shrink-0 tabular">{formatDuration(Math.round(e.seconds / 60) * 60)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {/* Stopped timers to log, as rows big enough to tap on a phone (a block may be a sliver). */}
      {onPending && pendingEntries.length > 0 && (
        <ul className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-1.5 sm:hidden" aria-label={t("views.dashboard.timeline.pendingList")}>
          {pendingEntries.map(e => (
            <li key={e.id} className="min-w-0">
              <button
                type="button"
                {...surface("glass")}
                onClick={() => onPending(e)}
                data-workspace-control="dashboard.timeline.pendingLog"
                className="stripes-pending flex min-h-touch w-full min-w-0 items-center justify-between gap-3 rounded-lg [--h:var(--spacing-touch)] pad-optical text-body-sm outline-clear focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="sr-only">
                  {t("views.dashboard.timeline.pendingLabel", { key: e.issueKey, duration: formatDurationLong(e.seconds) })}
                </span>
                <span aria-hidden className="min-w-0 truncate font-medium">{e.issueKey}</span>
                <span aria-hidden className="shrink-0 tabular">{formatDuration(e.seconds)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {/* The plans are drawn on the timeline (each block opens it); their notes and Delete fold under
          one line, counted, rather than a second list of the same plans. */}
      {planned.length > 0 && onEditPlanned && (
        <Disclosure title={t("views.dashboard.timeline.plannedList")} count={planned.length} className="mt-3 border-b-0">
          <ul className="grid gap-2" aria-label={t("views.dashboard.timeline.plannedList")}>
            {planned.map(p => (
              <li key={p.entry.id}>
                <PlannedEntryRow entry={p.entry} seconds={p.seconds} onEdit={onEditPlanned} editControl={flowControlProps("dashboard.timeline.plannedEdit")} />
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      <figcaption className="sr-only">
        {entries.length === 0
          ? t("views.dashboard.timeline.noEntries")
          : sorted
              .map(
                e =>
                  `${t("views.dashboard.timeline.entry", { key: e.issueKey, time: timeOfDay(e.start), duration: formatDurationLong(e.seconds) })}${e.live ? t("views.dashboard.timeline.running") : e.pending ? t("views.dashboard.timeline.toLog") : ""}`
              )
              .join("; ")}
        {planned.map(p => `; ${plannedKindLabel(p.entry.kind)} · ${t("ui.planned.status")} · ${formatDurationLong(p.seconds)}`).join("")}
        {todoSpans.map(s => `; ${t(s.linked ? "views.dashboard.timeline.todoLinked" : "views.dashboard.timeline.todoGap", { text: s.label, duration: formatDurationLong((s.end.getTime() - s.start.getTime()) / 1000) })}`).join("")}
      </figcaption>
    </figure>
  );
}
