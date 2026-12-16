import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { ChevronDown } from "lucide-react";
import type { useTimers } from "@/hooks/useTimers";
import { QuickControls, TickingElapsed, TimerRing } from "@/components/TimerControls";
import { SplitBar, SplitHeadline } from "@/components/agentActivity/SplitBar";
import { surface } from "@/components/app/surface";
import { issueId, issuePath } from "@/lib/issues";
import { agentTimerText, stackTimers } from "@/lib/timerFocus";
import { timeOfDay } from "@/lib/dates";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

type StackTimer = ReturnType<typeof useTimers>["timers"][number];

/** Who a folder's tab names: the coding agent running it (or its quiet session), else the device that holds it. */
function ownerText(tm: StackTimer): string | null {
  return agentTimerText(tm) ?? (tm.ownerLabel || null);
}

/**
 * Every running and paused timer as stacked archive folders (docs/design-system.md §6.1): a tab each
 * (ring, key, ticking time, who runs it: "Claude Code · project" or a device), in the stack's order
 * (`stackTimers`: the user's focus on top, then the others running, then the paused). The top folder
 * is open with its controls; any other opens under its tab (disclosures, several at once: opening one
 * never moves what is above it). The list scrolls inside itself past `listClassName`'s height.
 *
 * Props only (the timers and their fetch time come from the caller): the sidebar, focus mode and the
 * floating widget each draw it from what they hold. ↑ ↓ Home End move between the tabs.
 */
export function TimerStack({
  timers,
  fetchedAt,
  onOpen,
  empty = null,
  className,
  listClassName = "max-h-[min(24rem,60dvh)]",
}: {
  timers: readonly StackTimer[];
  fetchedAt: number;
  /** Called when an issue's link is followed (a mini window brings the app's window forward). */
  onOpen?: () => void;
  /** Drawn when no timer exists. */
  empty?: ReactNode;
  className?: string;
  /** The list's height limit (it scrolls inside past it). */
  listClassName?: string;
}) {
  const order = stackTimers(timers);
  const top = order[0];
  // Folders the user opened or closed against their default (the top open, the rest closed): a new
  // top opens by itself, and what the user chose for the others stays.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const isOpen = (id: string) => (top !== undefined && id === issueId(top)) !== flipped.has(id);
  const flip = (id: string) =>
    setFlipped(prev => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  if (order.length === 0) return <>{empty}</>;

  // The tabs' own keys (APG accordion): the arrows walk the tabs, Tab goes through what is open.
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("[data-folder-tab]"));
    const at = tabs.findIndex(b => b === document.activeElement);
    if (at < 0) return;
    e.preventDefault();
    const to = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (at + (e.key === "ArrowDown" ? 1 : -1) + tabs.length) % tabs.length;
    tabs[to]?.focus();
  };

  return (
    <section aria-label={t("ui.timer.stackLabel")} className={cn("grid min-h-0 grid-cols-[minmax(0,1fr)]", className)}>
      {/* A segmented list (§4.6): each folder a surface of its own, the 2 px gap between. Scrolls inside. */}
      <ul onKeyDown={onKeyDown} className={cn("segmented cast-room-y min-h-0 grid-cols-[minmax(0,1fr)] content-start overflow-y-auto overscroll-contain", listClassName)}>
        {order.map((tm, i) => {
          const id = issueId(tm);
          return <Folder key={id} timer={tm} fetchedAt={fetchedAt} first={i === 0} last={i === order.length - 1} open={isOpen(id)} onToggle={() => flip(id)} onOpen={onOpen} />;
        })}
      </ul>
    </section>
  );
}

/**
 * The tab's corners, concentric with the folder's (§4.5, 1): a corner of the segmented list's large radius
 * (the first folder's top, the last one's bottom while it is closed) takes `rounded-nested` from the
 * folder's `nest-xl`; a corner of the small inner radius is the floor, `rounded-xs` (the inner radius less
 * the 1 px border is never above it). An open folder's tab ends on its panel, not on a corner. Important, so
 * a closed folder's tab (its only child) keeps them over `segmented`'s own shape, the folder's outer radius.
 */
function tabCorners(top: boolean, bottom: boolean): string {
  if (top && bottom) return "rounded-nested!";
  if (top) return "rounded-nested! rounded-b-xs!";
  if (bottom) return "rounded-nested! rounded-t-xs!";
  return "rounded-xs!";
}

function Folder({
  timer: tm,
  fetchedAt,
  first,
  last,
  open,
  onToggle,
  onOpen,
}: {
  timer: StackTimer;
  fetchedAt: number;
  /** First and last in the list: the folder's large corners (`segmented`). */
  first: boolean;
  last: boolean;
  open: boolean;
  onToggle: () => void;
  onOpen?: () => void;
}) {
  const tabId = useId();
  const panelId = useId();
  const running = tm.state === "running";
  const owner = ownerText(tm);
  const quiet = !!tm.byAgent && !tm.byAgent.live;
  return (
    <li {...surface("card")} className={cn("nest-xl nest-inset-[1px] grid min-w-0 grid-cols-[minmax(0,1fr)] border", open ? "bg-card" : "bg-muted/50")}>
      {/* The folder's tab: the whole row opens or closes it. A control's height, its padding optical and the
          ring and chevron as far from the edges as from the top (pad-optical, icon-lead, §4.5, 2). */}
      <button
        type="button"
        id={tabId}
        data-folder-tab
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
        className={cn(
          "flex h-(--h) min-w-0 items-center gap-2 text-start text-body-sm outline-clear transition-colors [--h:var(--control-h)] pad-optical icon-lead hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring coarse:[--h:var(--spacing-touch)]",
          tabCorners(first, last && !open),
        )}
      >
        <TimerRing running={running} />
        <span className="sr-only">{running ? t("ui.timer.active") : t("ui.timer.paused")}</span>
        <span className="shrink-0 font-medium">{tm.issueKey}</span>
        <TickingElapsed state={tm.state} elapsedSeconds={tm.elapsedSeconds} fetchedAt={fetchedAt} className={cn("shrink-0", running ? "text-foreground" : "text-warning")} />
        {owner && <span className={cn("min-w-0 flex-1 truncate text-caption", quiet ? "text-warning" : "text-muted-foreground")}>{owner}</span>}
        <ChevronDown aria-hidden className={cn("ms-auto h-4 w-4 shrink-0 text-muted-foreground", open && "rotate-180")} />
      </button>
      {open && (
        <div id={panelId} role="region" aria-labelledby={tabId} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-1.5">
          <Link
            to={issuePath({ key: tm.issueKey, connectionId: tm.connectionId })}
            onClick={onOpen}
            className="min-w-0 flex-1 truncate text-body-sm text-primary-strong underline-offset-4 hover:underline"
          >
            {t("ui.timer.stackOpen", { key: tm.issueKey })}
          </Link>
          {tm.heldElsewhere ? (
            // Another device controls it: taken over on purpose, from its issue's page.
            <p className="w-full text-caption text-muted-foreground">
              {t("ui.timer.elsewhere", { device: tm.ownerLabel || t("ui.timer.anotherDevice"), time: tm.runningSince ? timeOfDay(tm.runningSince) : "" })}
            </p>
          ) : (
            <QuickControls issueKey={tm.issueKey} connectionId={tm.connectionId} compact={false} part="all" />
          )}
          {quiet && <p className="w-full text-caption text-muted-foreground">{t("ui.timer.agentOrphanedHint")}</p>}
          {/* My work vs. Claude's on this timer, when a Claude Code session measured it (docs/work/agent-activity.md). */}
          {tm.agentSplit && (
            <div className="grid w-full min-w-0 gap-1 py-1">
              <SplitHeadline buckets={tm.agentSplit.buckets} className="text-caption text-muted-foreground" />
              <SplitBar buckets={tm.agentSplit.buckets} noSession={tm.agentSplit.noSession} />
            </div>
          )}
        </div>
      )}
    </li>
  );
}
