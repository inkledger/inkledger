import { useEffect, useMemo } from "react";
import { Link } from "react-router";
import { SquareArrowOutUpRight } from "lucide-react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { QuickControls, TimerRing, TimerWhere } from "@/components/TimerControls";
import { TimerHoles } from "@/components/TimerHoles";
import { useElapsed, useTimers } from "@/hooks/useTimers";
import { formatDurationLong } from "@contracts/time";
import { issueId, issuePath } from "@/lib/issues";
import { t } from "@/i18n";

/** What the panel hangs from: the timer (issueId) and the block or row pressed. */
export type LiveTarget = { timer: string; el: HTMLElement };

/** The control pressed, or the timer's last piece when a hole just cut took it away. */
const controlOf = (at: LiveTarget): HTMLElement | null =>
  at.el.isConnected ? at.el : ([...document.querySelectorAll<HTMLElement>(`[data-live-timer="${CSS.escape(at.timer)}"]`)].filter(e => e.offsetWidth > 0).at(-1) ?? null);

/**
 * The running timer's panel, on its strip: open its issue, its controls (pause,
 * stop, move, discard), the holes cut in it and what is left to log. One
 * panel for all of its pieces.
 */
export function LiveTimerPanel({ at, summary, remoteId, onClose }: { at: LiveTarget; summary?: string; remoteId?: string; onClose: () => void }) {
  const { timers, fetchedAt } = useTimers();
  const timer = timers.find(x => issueId(x) === at.timer && x.state === "running");
  const elapsed = useElapsed(timer?.state ?? "paused", timer?.elapsedSeconds ?? 0, fetchedAt);
  const anchor = useMemo(() => ({ current: { getBoundingClientRect: () => controlOf(at)?.getBoundingClientRect() ?? new DOMRect() } }), [at]);
  // Stopped, logged or moved away: the strip it hung from is another thing now.
  const gone = !timer;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (!timer) return null;
  return (
    <Popover open onOpenChange={o => !o && onClose()}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        aria-label={t("ui.timer.activeOnLabel", { key: timer.issueKey, time: formatDurationLong(Math.round(elapsed / 60) * 60) })}
        align="end"
        collisionPadding={8}
        className="grid max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] grid-cols-[minmax(0,1fr)] gap-3 overflow-y-auto"
        // A press on the strip itself closes it there (Dashboard), not here and then open again.
        onInteractOutside={e => {
          if (e.target instanceof Node && controlOf(at)?.contains(e.target)) e.preventDefault();
        }}
        onCloseAutoFocus={e => {
          e.preventDefault();
          // Back to the strip, unless something it opened (Log time) has the focus.
          if (document.activeElement === document.body || document.activeElement === null) controlOf(at)?.focus();
        }}
      >
        <div className="grid min-w-0 gap-0.5">
          <p className="flex min-w-0 items-center gap-2 font-medium">
            <TimerRing running />
            <span className="truncate">{timer.issueKey}</span>
          </p>
          {summary && <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{summary}</p>}
        </div>
        <TimerWhere issueKey={timer.issueKey} connectionId={timer.connectionId} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to={issuePath({ key: timer.issueKey, connectionId: timer.connectionId, remoteId })}>
              <SquareArrowOutUpRight className="h-4 w-4" aria-hidden />
              {t("ui.timer.openIssue")}
            </Link>
          </Button>
          <QuickControls issueKey={timer.issueKey} connectionId={timer.connectionId} compact={false} part="all" />
        </div>
        <div className="grid gap-3 border-t pt-3">
          <TimerHoles timer={timer} />
          <p className="flex items-baseline justify-between gap-2 text-body-sm">
            <span className="text-muted-foreground">{t("ui.timer.toLog")}</span>
            <span className="font-medium tabular">{formatDurationLong(Math.round(elapsed / 60) * 60)}</span>
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
