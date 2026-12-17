import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Minimize2 } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useTimers } from "@/hooks/useTimers";
import { useThemeSync } from "@/hooks/useThemeColor";
import { useWidgetLive } from "@/components/widget/useWidgetLive";
import { AgentWriteAlert, AlertBody, QuietTimerAlert, TimerLogAlert } from "@/components/widget/WidgetAlert";
import { WidgetPill } from "@/components/widget/WidgetPill";
import { useDragButton } from "@/components/widget/useDragButton";
import { TimerStack } from "@/components/TimerStack";
import { BrandMark } from "@/components/app/BrandMark";
import { Chip } from "@/components/app/Chip";
import { UpdateChip } from "@/components/UpdateGate";
import { PageSpinner } from "@/components/app/States";
import { lazyPart } from "@/components/app/lazyPart";
import { surface } from "@/components/app/surface";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { alertQueue, answeredHere, emptyMemory, keepRunning, learnAlerts, needsAttention, putOff, remember, shouldShow, staysMinimized, type QueueMemory } from "@/lib/alertQueue";
import { titleTimer } from "@/lib/timerFocus";
import {
  isNative,
  nativeInfo,
  showNativeWindow,
  versionAtLeast,
  WIDGET_PILL_SINCE,
  WIDGET_SINCE,
  widgetAttention,
  widgetHide,
  widgetMinimize,
  widgetShow,
  widgetStatus,
} from "@/lib/native";
import { t } from "@/i18n";

// The timer dialogs the stack's controls may ask (Play beside other timers, Play over an open hole,
// Move to another issue): drawn here too, as the app's shell does, on demand.
const QUIET = { quiet: true };
const StartChoiceDialog = lazyPart(() => import("@/components/StartChoiceDialog").then(m => m.StartChoiceDialog), QUIET);
const StartParallelDialog = lazyPart(() => import("@/components/StartParallelDialog").then(m => m.StartParallelDialog), QUIET);
const QuickStart = lazyPart(() => import("@/components/QuickStart").then(m => m.QuickStart), QUIET);

/** A command to the widget's own window; nothing in a browser tab, and a refusal is never the page's problem. */
const toWindow = (command: () => Promise<void>) => {
  if (isNative()) void command().catch(() => undefined);
};

/**
 * For as long as the page lives, the alerts it has had in front (`needsAttention`) and every alert it
 * has had in its queue (`learnAlerts`): a remount of the widget (signed back in, the server back) brings
 * none of them forward again, nor out of the pill.
 */
const seenAlerts = new Set<string>();
const knownAlerts = new Set<string>();

/**
 * The app's window, brought forward (a browser tab: the app in its own tab), on one of its pages when given
 * (an issue the widget links to), else as it is.
 */
const openApp = (path?: string) => {
  if (isNative()) void showNativeWindow(path).catch(() => undefined);
  else window.open(path ?? "/", "inkledger");
};

/**
 * The floating widget (the native app's always-on-top window "widget", docs/native.md): every timer as
 * the stack of folders and, over it, one alert at a time, the oldest first (`alertQueue`): a coding
 * agent's write to approve, a stopped timer to log, a coding agent's quiet timer. "+N waiting" counts
 * the others. Outside the app's shell (no sidebar, watchers, notifications or dialogs of its own): the
 * main window does all that once. Minimised (apps from WIDGET_PILL_SINCE), the window is a pill
 * (`WidgetPill`) until the user restores it or a new alert comes to the front.
 */
export default function WidgetPage() {
  const { user, isLoading, isAuthenticated, isUnreachable } = useAuth();
  useEffect(() => {
    document.title = t("ui.widget.docTitle");
  }, []);
  if (isLoading) return <PageSpinner />;
  if (isUnreachable) return <Note text={t("ui.app.serverDown")} />;
  if (!isAuthenticated || user?.mustChangePassword) return <Note text={t("ui.widget.signedOut")} action />;
  return (
    <TooltipProvider delayDuration={200}>
      <Widget />
    </TooltipProvider>
  );
}

function Widget() {
  useThemeSync();
  useWidgetLive();
  const decisions = trpc.decisions.list.useQuery(undefined, { refetchInterval: 30_000 });
  const { timers, query } = useTimers();
  const [memory, setMemory] = useState<QueueMemory>(emptyMemory);
  // What the lists say now, remembered by this window as they arrive (a quiet timer takes its place in
  // the queue from the fetch that first showed it quiet; what was put off or answered and is gone is forgotten).
  const [read, setRead] = useState<readonly [unknown, unknown]>([undefined, undefined]);
  if (read[0] !== decisions.data || read[1] !== query.data) {
    setRead([decisions.data, query.data]);
    setMemory(m => remember(m, decisions.data ?? [], query.data ?? [], query.dataUpdatedAt));
  }
  const queue = alertQueue(decisions.data ?? [], timers, memory);
  const head = queue[0];
  const loaded = decisions.isSuccess && query.isSuccess;

  // The window's commands, only from the app version that has them (decided once, before any is sent),
  // and the pill the user left it as: the app opens the window full size (an older server's page has no
  // way out of a pill), so it is shaped here before anything shows it.
  const [commands, setCommands] = useState<boolean | null>(isNative() ? null : false);
  const [pillable, setPillable] = useState(false);
  const [pill, setPill] = useState(false);
  /** The window's shape as last sent: full until the start says otherwise. */
  const shaped = useRef(false);
  useEffect(() => {
    if (!isNative()) return;
    const start = async () => {
      const info = await nativeInfo();
      const ok = !!info && versionAtLeast(info.version, WIDGET_SINCE);
      const canPill = ok && versionAtLeast(info.version, WIDGET_PILL_SINCE);
      const minimized = canPill && (await widgetStatus().catch(() => undefined))?.minimized === true;
      if (minimized) await widgetMinimize(true).catch(() => undefined);
      shaped.current = minimized;
      setPillable(canPill);
      setPill(minimized);
      setCommands(ok);
    };
    void start().catch(() => setCommands(false));
  }, []);
  // A new alert (one this page never had, in front or behind): the whole widget again, before the window
  // comes forward below, so a request never waits hidden in the pill.
  const ids = queue.map(a => a.id);
  if (pill && commands && loaded && !staysMinimized(pill, ids, knownAlerts)) setPill(false);
  // The window follows the pill (the user's choice, or a new alert's restore), told only of a change.
  useEffect(() => {
    if (!commands || !pillable || shaped.current === pill) return;
    shaped.current = pill;
    toWindow(() => widgetMinimize(pill));
  }, [commands, pillable, pill]);
  // A new alert in front, or a new one anywhere in the queue: the window comes forward (once per alert,
  // never for one put off coming back).
  const idsKey = ids.join("\n");
  useEffect(() => {
    if (!commands || !loaded) return;
    const ahead = needsAttention(head?.id, seenAlerts);
    const fresh = learnAlerts(idsKey ? idsKey.split("\n") : [], knownAlerts);
    if (ahead || fresh) toWindow(widgetAttention);
  }, [commands, loaded, head?.id, idsKey]);
  // Up while something waits or runs, out of the way otherwise.
  const show = shouldShow(loaded, queue.length, timers);
  useEffect(() => {
    if (commands && show !== null) toWindow(show ? widgetShow : widgetHide);
  }, [commands, show]);

  // An issue's link leads to the app's window: this one stays the widget.
  const keepHere = (e: MouseEvent<HTMLDivElement>) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!(a instanceof HTMLAnchorElement)) return;
    const url = new URL(a.href);
    if (url.origin !== window.location.origin) return;
    e.preventDefault();
    // The page it names, in the app's window (an issue's link opens that issue there).
    openApp(url.pathname === "/" ? undefined : url.pathname + url.search + url.hash);
  };

  // Minimised and restored by the user: the keyboard goes on to the control that takes the place of
  // the one pressed (restored by a new alert, it stays where it is: the window never takes it).
  const pillButton = useRef<HTMLButtonElement>(null);
  const minimizeButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<"pill" | "full" | null>(null);
  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    (next === "pill" ? pillButton : next === "full" ? minimizeButton : null)?.current?.focus();
  }, [pill]);
  const minimize = (minimized: boolean) => {
    focusNext.current = minimized ? "pill" : "full";
    setPill(minimized);
  };

  // Until the start is known (the app's version, the pill left before): nothing drawn, so a reload of
  // the pill's window never flashes the whole widget in it.
  if (commands === null) return <div data-tauri-drag-region className="h-dvh bg-canvas" />;
  if (pill) {
    return <WidgetPill timer={titleTimer(timers)} fetchedAt={query.dataUpdatedAt} waiting={queue.length} onRestore={() => minimize(false)} buttonRef={pillButton} />;
  }

  const waiting = queue.length - 1;
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-canvas p-1.5" onClickCapture={keepHere}>
      <div {...surface("panel")} className="flex min-h-0 flex-1 flex-col overflow-clip rounded-2xl border bg-card">
        {/* The window has no title bar: its header moves it (data-tauri-drag-region on what is not a control). */}
        <header data-tauri-drag-region className="flex min-h-target shrink-0 items-center gap-2 border-b px-3 py-1.5">
          <span data-tauri-drag-region="deep" className="flex shrink-0">
            <BrandMark className="h-6 w-6" />
          </span>
          <h1 data-tauri-drag-region className="min-w-0 flex-1 truncate font-display text-body-sm font-semibold">
            {head ? t("ui.widget.alert") : t("ui.widget.timers")}
          </h1>
          <span role="status" className="flex shrink-0 gap-1">
            <UpdateChip />
            {waiting > 0 && <Chip tone="warning">{t("ui.widget.waiting", { count: waiting })}</Chip>}
          </span>
          {pillable && (
            <Button ref={minimizeButton} variant="ghost" size="icon-sm" className="shrink-0" aria-label={t("ui.widget.minimize")} onClick={() => minimize(true)}>
              <Minimize2 aria-hidden />
            </Button>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {!loaded ? (
            <PageSpinner />
          ) : head ? (
            <AlertBody key={head.id} label={t("ui.widget.alert")}>
              {head.kind === "agent-write" ? (
                <AgentWriteAlert d={head.decision} onLater={() => setMemory(m => putOff(m, head.id))} />
              ) : head.kind === "timer-log" ? (
                <TimerLogAlert d={head.decision} onOpenApp={() => openApp()} onAnswered={() => setMemory(m => answeredHere(m, head.id))} />
              ) : (
                <QuietTimerAlert timer={head.timer} onKeep={() => setMemory(m => keepRunning(m, head.id))} />
              )}
            </AlertBody>
          ) : (
            // Inset by the panel's own radius (p-3, as the header's px-3): past the exception of §4.5, 1,
            // the folders keep their own corners, wherever the list is scrolled.
            <div className="p-3">
              <TimerStack
                timers={timers}
                fetchedAt={query.dataUpdatedAt}
                listClassName="max-h-none"
                empty={<p className="px-1 py-4 text-center text-body-sm text-muted-foreground">{t("ui.widget.empty")}</p>}
              />
            </div>
          )}
        </div>
      </div>
      <StartChoiceDialog />
      <StartParallelDialog />
      <QuickStart />
    </div>
  );
}

/**
 * Signed out or the server away: said in the widget, with the way to the app's window. Left minimised,
 * the window stays the pill (only the user or a new alert restores it): the note then is a pill too,
 * the mark and the way to the app, or the text cut to its width (whole in its title), moved as the pill
 * (`WidgetPill`: the whole of it, its button once a press moves). The pill's window
 * is told by its height (under 6rem: the pill's is 52 px, the full widget's at least 220).
 */
function Note({ text, action = false }: { text: string; action?: boolean }): ReactNode {
  const drag = useDragButton(() => openApp());
  return (
    <>
      <div data-tauri-drag-region="deep" className="hidden h-dvh min-h-0 cursor-move items-center bg-canvas p-1 [@media(max-height:6rem)]:flex">
        <div {...surface("panel")} className="flex min-w-0 flex-1 items-center gap-1 rounded-full border bg-card p-1">
          <span className="flex shrink-0">
            <BrandMark className="size-8 rounded-full" />
          </span>
          {action ? (
            <>
              <span role="status" className="sr-only">
                {text}
              </span>
              <Button variant="ghost" size="sm" className="min-w-0 flex-1 cursor-move rounded-full pill-ends" title={text} {...drag}>
                <span className="truncate">{t("ui.widget.openApp")}</span>
              </Button>
            </>
          ) : (
            <p role="status" title={text} className="min-w-0 flex-1 truncate px-2 text-body-sm text-muted-foreground">
              {text}
            </p>
          )}
        </div>
      </div>
      <NoteFull text={text} action={action} />
    </>
  );
}

function NoteFull({ text, action }: { text: string; action: boolean }): ReactNode {
  return (
    <div data-tauri-drag-region="deep" className="flex h-dvh flex-col items-center justify-center gap-3 bg-canvas p-4 text-center [@media(max-height:6rem)]:hidden">
      <BrandMark className="h-8 w-8" />
      <p role="status" className="text-body-sm text-muted-foreground">
        {text}
      </p>
      {action && (
        <Button size="sm" variant="outline" onClick={() => openApp()}>
          {t("ui.widget.openApp")}
        </Button>
      )}
    </div>
  );
}
