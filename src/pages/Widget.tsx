import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useTimers } from "@/hooks/useTimers";
import { useThemeSync } from "@/hooks/useThemeColor";
import { useWidgetLive } from "@/components/widget/useWidgetLive";
import { AgentWriteAlert, AlertBody, QuietTimerAlert, TimerLogAlert } from "@/components/widget/WidgetAlert";
import { TimerStack } from "@/components/TimerStack";
import { BrandMark } from "@/components/app/BrandMark";
import { Chip } from "@/components/app/Chip";
import { UpdateChip } from "@/components/UpdateGate";
import { PageSpinner } from "@/components/app/States";
import { lazyPart } from "@/components/app/lazyPart";
import { surface } from "@/components/app/surface";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { alertQueue, answeredHere, emptyMemory, keepRunning, needsAttention, putOff, remember, shouldShow, type QueueMemory } from "@/lib/alertQueue";
import { isNative, nativeInfo, showNativeWindow, versionAtLeast, WIDGET_SINCE, widgetAttention, widgetHide, widgetShow } from "@/lib/native";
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

/** The app's window, brought forward (a browser tab: the app in its own tab). */
const openApp = () => {
  if (isNative()) void showNativeWindow().catch(() => undefined);
  else window.open("/", "inkledger");
};

/**
 * The floating widget (the native app's always-on-top window "widget", docs/native.md): every timer as
 * the stack of folders and, over it, one alert at a time, the oldest first (`alertQueue`): a coding
 * agent's write to approve, a stopped timer to log, a coding agent's quiet timer. "+N waiting" counts
 * the others. Outside the app's shell (no sidebar, watchers, notifications or dialogs of its own): the
 * main window does all that once.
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

  // The window's commands, only from the app version that has them (decided once, before any is sent).
  const [commands, setCommands] = useState<boolean | null>(isNative() ? null : false);
  useEffect(() => {
    if (!isNative()) return;
    void nativeInfo()
      .then(info => setCommands(!!info && versionAtLeast(info.version, WIDGET_SINCE)))
      .catch(() => setCommands(false));
  }, []);
  // A new alert in front: the window comes forward (once per alert, never for one put off coming back).
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (commands && loaded && needsAttention(head?.id, seen.current)) toWindow(widgetAttention);
  }, [commands, loaded, head?.id]);
  // Up while something waits or runs, out of the way otherwise.
  const show = shouldShow(loaded, queue.length, timers);
  useEffect(() => {
    if (commands && show !== null) toWindow(show ? widgetShow : widgetHide);
  }, [commands, show]);

  // An issue's link leads to the app's window: this one stays the widget.
  const keepHere = (e: MouseEvent<HTMLDivElement>) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!(a instanceof HTMLAnchorElement) || new URL(a.href).origin !== window.location.origin) return;
    e.preventDefault();
    openApp();
  };

  const waiting = queue.length - 1;
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-canvas p-1.5" onClickCapture={keepHere}>
      <div {...surface("panel")} className="flex min-h-0 flex-1 flex-col overflow-clip rounded-2xl border bg-card">
        {/* The window has no title bar: its header moves it (data-tauri-drag-region on what is not a control). */}
        <header data-tauri-drag-region className="flex min-h-target shrink-0 items-center gap-2 border-b px-3 py-1.5">
          <span data-tauri-drag-region className="flex shrink-0">
            <BrandMark className="h-6 w-6" />
          </span>
          <h1 data-tauri-drag-region className="min-w-0 flex-1 truncate font-display text-body-sm font-semibold">
            {head ? t("ui.widget.alert") : t("ui.widget.timers")}
          </h1>
          <span role="status" className="flex shrink-0 gap-1">
            <UpdateChip />
            {waiting > 0 && <Chip tone="warning">{t("ui.widget.waiting", { count: waiting })}</Chip>}
          </span>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {!loaded ? (
            <PageSpinner />
          ) : head ? (
            <AlertBody key={head.id} label={t("ui.widget.alert")}>
              {head.kind === "agent-write" ? (
                <AgentWriteAlert d={head.decision} onLater={() => setMemory(m => putOff(m, head.id))} />
              ) : head.kind === "timer-log" ? (
                <TimerLogAlert d={head.decision} onOpenApp={openApp} onAnswered={() => setMemory(m => answeredHere(m, head.id))} />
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

/** Signed out or the server away: said in the widget, with the way to the app's window. */
function Note({ text, action = false }: { text: string; action?: boolean }): ReactNode {
  return (
    <div data-tauri-drag-region className="flex h-dvh flex-col items-center justify-center gap-3 bg-canvas p-4 text-center">
      <BrandMark className="h-8 w-8" />
      <p role="status" className="text-body-sm text-muted-foreground">
        {text}
      </p>
      {action && (
        <Button size="sm" variant="outline" onClick={openApp}>
          {t("ui.widget.openApp")}
        </Button>
      )}
    </div>
  );
}
