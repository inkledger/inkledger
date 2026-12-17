import { toastError } from "@/lib/errorText";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { trpc } from "@/lib/trpc";
import { useTimers } from "@/hooks/useTimers";
import { useStartTimer } from "@/hooks/useStartTimer";
import { quickStart } from "@/lib/quickStart";
import { issueId } from "@/lib/issues";
import {
  isNative,
  nativeCommandOf,
  nativeInfo,
  onNativeEvent,
  setProfileInfo,
  setTrayTimer,
  setTrayTimers,
  TRAY_TIMERS_SINCE,
  versionAtLeast,
  type NativeCommand,
  type TrayLine,
  type TrayTimer,
} from "@/lib/native";
import { useAuth } from "@/hooks/useAuth";
import { useTrackerSites } from "@/hooks/useConnections";
import { toast } from "sonner";
import { t } from "@/i18n";
import { stackTimers, userFocusTimer } from "@/lib/timerFocus";

type ListedTimer = { issueKey: string; connectionId: number; state: string; elapsedSeconds: number; byAgent?: { label: string; live: boolean } | null };

/**
 * The menu bar's list (apps with set_tray_timers): every timer in the stack's order, the user's focus
 * first (the title and ⌥⇧P), each said by who runs it (a coding agent) or by its issue's summary.
 */
export function trayLines(timers: readonly ListedTimer[], summaryOf: (t: ListedTimer) => string | null, sinceFetchSeconds: number): TrayLine[] {
  return timers.map(tm => ({
    issueKey: tm.issueKey,
    connectionId: tm.connectionId,
    label: tm.byAgent ? (tm.byAgent.live ? tm.byAgent.label : t("ui.timer.agentOrphaned", { agent: tm.byAgent.label })) : summaryOf(tm),
    // As of now, not of the last fetch: the menu bar ticks from here.
    elapsedSeconds: tm.elapsedSeconds + (tm.state === "running" ? sinceFetchSeconds : 0),
    running: tm.state === "running",
  }));
}

/**
 * The native app's menu bar and global shortcuts, wired to the same timer
 * logic as the page: the running timer (else the last paused one) is shown
 * in the menu bar; its commands come back here and run the app's mutations,
 * so stopping still opens the log dialog with the right placement.
 */
export function useNativeBridge() {
  const native = isNative();
  const utils = trpc.useUtils();
  const timerState = useTimers();
  const { timers } = timerState;
  const issues = trpc.issues.all.useQuery(undefined, {
    staleTime: 60_000,
    enabled: native,
  });

  // Timers side by side: the tray shows (and ⌥⇧P pauses) the user's own focus, never a coding agent's
  // timer while the user has one; apps that list them all get every timer (set_tray_timers).
  const current = userFocusTimer(timers);
  const [lists, setLists] = useState<boolean | null>(null);
  useEffect(() => {
    if (!native) return;
    // An app from before the list (or one that does not say its version) keeps the single timer.
    void nativeInfo()
      .then(info => setLists(!!info && versionAtLeast(info.version, TRAY_TIMERS_SINCE)))
      .catch(() => setLists(false));
  }, [native]);
  const stack = stackTimers(timers);
  const summaryOf = (tm: ListedTimer) =>
    // By identity: the same key may be on two trackers.
    issues.data?.find(i => issueId(i) === issueId(tm))?.summary ?? null;

  const summary = current
    ? // By identity: the same key may be on two trackers.
      (issues.data?.find(i => issueId(i) === issueId(current))?.summary ?? null)
    : null;
  const trayKey = lists
    ? `${stack.map(tm => `${issueId(tm)}|${tm.state}|${tm.elapsedSeconds}|${tm.byAgent?.live ?? "-"}|${summaryOf(tm)}`).join(" ")}|${stack.some(tm => tm.state === "running") ? timerState.fetchedAt : 0}`
    : current
      ? `${current.issueKey}|${current.state}|${current.elapsedSeconds}|${current.state === "running" ? timerState.fetchedAt : 0}|${summary}`
      : "none";

  useEffect(() => {
    if (!native || lists === null) return;
    if (lists) {
      void setTrayTimers(trayLines(stack, summaryOf, Math.max(0, Date.now() - timerState.fetchedAt) / 1000));
      return;
    }
    const tray: TrayTimer | null = current
      ? {
          issueKey: current.issueKey,
          summary,
          // As of now, not of the last fetch: the menu bar ticks from here.
          elapsedSeconds:
            current.elapsedSeconds +
            (current.state === "running" ? Math.max(0, Date.now() - timerState.fetchedAt) / 1000 : 0),
          running: current.state === "running",
        }
      : null;
    void setTrayTimer(tray);
    // Only when what the menu bar shows changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native, lists, trayKey]);

  // Who is signed in on this server: the profiles list shows it.
  const { user } = useAuth();
  const site = useTrackerSites()[0]?.host;
  useEffect(() => {
    if (native && user) void setProfileInfo(user.displayName, site ?? user.username ?? "");
  }, [native, user, site]);

  const start = useStartTimer({ announce: true, ask: false });
  const invalidate = () => utils.timers.list.invalidate();
  const pause = trpc.timers.pause.useMutation({
    onSuccess: (_r, { issueKey }) => {
      void invalidate();
      toast.success(t("ui.nativeBridge.paused", { key: issueKey }));
    },
    onError: e => toastError(e),
  });
  const stop = trpc.timers.stop.useMutation({
    // Asked to be logged by the server, on every page (DecisionHost): here at once, stream or not.
    onSuccess: () => void Promise.all([invalidate(), utils.decisions.list.invalidate()]),
    onError: e => toastError(e),
  });

  // The handler sees the latest timer without re-subscribing.
  const latest = useRef({ current, timers, start, pause, stop });
  useEffect(() => {
    latest.current = { current, timers, start, pause, stop };
  });

  // One of the app's pages asked from another window (the widget's "Open issue": show_window with a path).
  const navigate = useNavigate();
  useEffect(() => {
    if (!native) return;
    return onNativeEvent<string>("open-path", path => {
      if (typeof path === "string" && path.startsWith("/") && !path.startsWith("//")) void navigate(path);
    });
  }, [native, navigate]);

  useEffect(() => {
    if (!native) return;
    return onNativeEvent<NativeCommand>("native-command", payload => {
      const { current, timers, start, pause, stop } = latest.current;
      const { cmd, issueKey, connectionId } = nativeCommandOf(payload);
      // A line of the menu bar's list: that timer, by identity (gone meanwhile: nothing).
      if (issueKey !== undefined) {
        const target = timers.find(tm => tm.issueKey === issueKey && (connectionId === undefined || tm.connectionId === connectionId));
        if (!target) return;
        const on = { issueKey: target.issueKey, connectionId: target.connectionId };
        if (cmd === "pause" && target.state === "running") pause.mutate(on);
        else if (cmd === "stop") stop.mutate(on);
        return;
      }
      if (cmd === "quick-start") quickStart.set(true);
      else if (!current) {
        if (cmd === "toggle") quickStart.set(true);
      } else if (cmd === "toggle") {
        const on = { issueKey: current.issueKey, connectionId: current.connectionId };
        if (current.state === "running") pause.mutate(on);
        else start.mutate(on);
      } else if (cmd === "stop") stop.mutate({ issueKey: current.issueKey, connectionId: current.connectionId });
    });
  }, [native]);
}
