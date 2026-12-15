import { useEffect, useState } from "react";
import { NavLink, useLocation } from "react-router";
import { Ellipsis, Play } from "lucide-react";
import { formatHMS } from "@contracts/time";
import { useElapsed, useTimers } from "@/hooks/useTimers";
import { useUnreadCount } from "@/hooks/useUnreadCount";
import { quickStart } from "@/lib/quickStart";
import { navEntryFor, navItems, TAB_ROUTES } from "@/lib/nav";
import { TimerRing } from "@/components/TimerControls";
import { lazyPart } from "@/components/app/lazyPart";
import { ModuleSlot } from "@/modules/ModuleHost";
import { mobileMore } from "@/modules/sandbox/sheet";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { surface } from "@/components/app/surface";
import { WorkspaceScopeProvider } from "@/lib/workspace/provider";
import { useWorkspace } from "@/lib/workspace/context";
import { flowControlProps } from "@/lib/workspace/instrumentation";
import { WorkspaceInteractionBoundary } from "@/lib/workspace/interaction";
import { isPlaced, placementsFor } from "@/lib/workspace/utils";
import { prefersReducedMotion } from "@/lib/dom";
import { runningTimers, userFocusTimer } from "@/lib/timerFocus";

const MobileTimerSheet = lazyPart(() => import("@/components/mobile/MobileTimerSheet").then(m => m.MobileTimerSheet));
const MobileMoreSheet = lazyPart(() => import("@/components/mobile/MobileMoreSheet").then(m => m.MobileMoreSheet));

const CELL =
  "relative flex min-h-touch min-w-0 flex-col items-center justify-center gap-0.5 rounded-md text-2xs font-medium text-muted-foreground transition-colors focus-visible:outline-clear focus-visible:ring-2 focus-visible:ring-ring";
/** Active tab: accent text and a short bar on the top edge (as in the sidebar). */
const ACTIVE =
  "text-primary-strong before:absolute before:-top-1 before:h-0.5 before:w-6 before:rounded-full before:bg-primary";

function Tab({ to, controlId }: { to: string; controlId: string }) {
  const { pathname } = useLocation();
  const unread = useUnreadCount();
  const item = navItems()
    .flatMap(g => g.items)
    .find(i => i.to === to);
  if (!item) return null;
  const { label, icon: Icon } = item;
  const news = to === "/issues" && unread > 0;
  return (
    <NavLink
      to={to}
      end={to === "/"}
      {...flowControlProps(controlId)}
      onClick={e => {
        // Tapping the page you are on takes you back to its top.
        if (pathname !== to) return;
        e.preventDefault();
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }}
      className={({ isActive }) => cn(CELL, isActive && ACTIVE)}
      // Stands out only while it is the current page (aria-current, set by NavLink).
      {...surface("nav", { current: true, edge: false })}
    >
      <span className="relative">
        <Icon className="h-5 w-5" aria-hidden />
        {news && (
          <span
            aria-hidden
            className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-primary-strong ring-2 ring-canvas"
            {...surface("chip")}
          />
        )}
      </span>
      <span className="max-w-full truncate">{label}</span>
      {news && (
        <span className="sr-only">
          {t("ui.layout.issuesWithNews", { count: unread })}
        </span>
      )}
    </NavLink>
  );
}

/**
 * The bar's center: starts a timer when none exists, otherwise shows the
 * user's tracked one live (never a coding agent's while the user has one)
 * and opens the timers sheet.
 */
function TimerButton({ onOpen }: { onOpen: () => void }) {
  const { timers, fetchedAt } = useTimers();
  const timer = userFocusTimer(timers);
  const elapsed = useElapsed(timer?.state ?? "paused", timer?.elapsedSeconds ?? 0, fetchedAt);
  // Raised by its offset, not a transform: a transform would make it its own
  // layer and a light's shadow would fall on its face.
  const round =
    // A finger's 44 px (12 × 3.5 = 42 px at the compact root fell short of the tabs' contract).
    "relative -top-3 flex size-touch flex-col items-center justify-center gap-0.5 rounded-full shadow-sm ring-4 ring-canvas transition-colors focus-visible:outline-clear focus-visible:ring-ring";

  if (!timer) {
    return (
      <button
        type="button"
        aria-label={t("ui.layout.startTimer")}
        data-anchor="timer"
        onClick={() => quickStart.set(true)}
        {...surface("control")}
        {...flowControlProps("mobile.timer.start")}
        className={cn(round, "bg-primary text-primary-foreground active:bg-primary-strong")}
      >
        <Play className="h-5 w-5 translate-x-px" fill="currentColor" aria-hidden />
      </button>
    );
  }
  const running = timer.state === "running";
  const hms = formatHMS(elapsed);
  // Timers side by side: how many more run beside it (all of them in the sheet).
  // The shown one may be the user's paused timer beside a coding agent's running one.
  const more = runningTimers(timers).filter(tm => tm !== timer).length;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${t(running ? "ui.timer.activeOnLabel" : "ui.timer.pausedOnLabel", {
        key: timer.issueKey,
        time: hms,
      })}${more > 0 ? `, ${t("ui.timer.moreRunning", { count: more })}` : ""}`}
      onClick={onOpen}
      data-anchor="timer"
      {...surface("control")}
      {...flowControlProps("mobile.timer.open")}
      className={cn(round, "border bg-card active:bg-accent")}
    >
      <TimerRing running={running} className="h-5 w-5" />
      <span
        className={cn(
          "text-2xs font-semibold leading-none tabular",
          running ? "text-foreground" : "text-warning"
        )}
      >
        {hms.slice(0, -3)}
      </span>
      {more > 0 && (
        <span aria-hidden {...surface("chip")} className="absolute -right-1 -top-1 rounded-full border bg-card px-1 text-2xs font-semibold leading-tight text-foreground tabular">
          {t("ui.timer.moreRunning", { count: more })}
        </span>
      )}
    </button>
  );
}

/**
 * Phones and tablets: the sections used all day and the timer, one tap away
 * at the bottom of the screen. Steps aside while the soft keyboard is up.
 */
function MobileTabBarContent() {
  const { pathname } = useLocation();
  const { workspace } = useWorkspace();
  const [timersOpen, setTimersOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  // A framed module's row in it may ask it to close (its own sheet opening).
  useEffect(() => mobileMore.onClose(() => setMoreOpen(false)), []);
  // Mounted at first open (their clocks and queries stay off until then), kept after so closing animates.
  const [timersSeen, setTimersSeen] = useState(false);
  const [moreSeen, setMoreSeen] = useState(false);
  if (timersOpen && !timersSeen) setTimersSeen(true);
  if (moreOpen && !moreSeen) setMoreSeen(true);
  const entry = navEntryFor(pathname);
  // A page under a tab's section (the Desk under Issues) stays on that tab.
  const inMore =
    entry !== null && !TAB_ROUTES.includes(entry.to) && !(entry.parent && TAB_ROUTES.includes(entry.parent.to));
  const visibleTabs = placementsFor(workspace, "mobile.tabs");
  const density = visibleTabs.some(placement => placement.variant === "expanded") ? "expanded" : visibleTabs.every(placement => placement.variant === "compact") ? "compact" : "default";
  // The bar's height feeds --bottom-nav-h through CSS, so wide screens and the soft keyboard still zero it.
  useEffect(() => {
    if (density === "default") return;
    const root = document.documentElement;
    root.dataset.tabDensity = density;
    return () => {
      delete root.dataset.tabDensity;
    };
  }, [density]);

  return (
    <>
      <nav
        aria-label={t("ui.layout.tabBar")}
        data-tab-bar
        // A bar that stays put at the bottom: focus is never left under it (useFocusClearOfBars).
        data-chrome="bottom"
        {...surface("glass")}
        className={cn(
          "fixed inset-x-0 bottom-0 z-30 border-t bg-canvas/90 backdrop-blur lg:hidden [html[data-keyboard]_&]:hidden",
          "pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
        )}
      >
        {/* Add-ons' anchor on the bar's top-right edge (e.g. a player while music plays). */}
        {isPlaced(workspace, "mobile.dock", "mobile.dock") && (
          <div data-workspace-area="mobile.dock" data-workspace-anchor="mobile.dock" className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-0 h-0 w-0">
            <ModuleSlot id="mobile-dock" />
          </div>
        )}
        <div
          data-workspace-variant={density}
          // One equal column per tab, however many the layout shows (five by default, as before).
          className={cn("mx-auto grid max-w-md auto-cols-[minmax(0,1fr)] grid-flow-col items-center px-1", density === "compact" ? "h-12" : density === "expanded" ? "h-16" : "h-14")}
        >
          {visibleTabs.map(placement => {
            switch (placement.anchorId) {
              case "mobile.home":
                return <Tab key={placement.anchorId} to="/" controlId="mobile.tabs.home" />;
              case "mobile.board":
                return <Tab key={placement.anchorId} to="/board" controlId="mobile.tabs.board" />;
              case "mobile.issues":
                return <Tab key={placement.anchorId} to="/issues" controlId="mobile.tabs.issues" />;
              case "mobile.timer.active":
                return (
                  <div key={placement.anchorId} className="flex justify-center">
                    <TimerButton onOpen={() => setTimersOpen(true)} />
                  </div>
                );
              case "mobile.more":
                return (
                  <button
                    key={placement.anchorId}
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={moreOpen}
                    aria-current={inMore ? "page" : undefined}
                    onClick={() => setMoreOpen(true)}
                    className={cn(CELL, inMore && ACTIVE)}
                    {...surface("nav", { current: true, edge: false })}
                    {...flowControlProps("mobile.tabs.more")}
                  >
                    <Ellipsis className="h-5 w-5" aria-hidden />
                    <span className="max-w-full truncate">{t("ui.layout.more")}</span>
                  </button>
                );
              default:
                return null;
            }
          })}
        </div>
      </nav>
      {timersSeen && <MobileTimerSheet open={timersOpen} onOpenChange={setTimersOpen} />}
      {moreSeen && <MobileMoreSheet open={moreOpen} onOpenChange={setMoreOpen} />}
    </>
  );
}

export function MobileTabBar() {
  return (
    <WorkspaceScopeProvider scope={{ surfaceId: "mobile-tabs", deviceClass: "mobile" }}>
      <WorkspaceInteractionBoundary><MobileTabBarContent /></WorkspaceInteractionBoundary>
    </WorkspaceScopeProvider>
  );
}
