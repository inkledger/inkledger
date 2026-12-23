import { toastError } from "@/lib/errorText";
import { useRef } from "react";
import { trpc } from "@/lib/trpc";
import { announceSwitched } from "@/lib/timerLog";
import { newOpId, thisDevice, timerConflictOf } from "@/lib/timerConflict";
import { toast } from "sonner";
import { addDays, dayKey, minuteSpan, startOfDay, type TimeSpan } from "@contracts/time";
import { missingSpans, openGap, scheduleFor } from "@contracts/workSchedule";
import { startChoice } from "@/lib/startChoice";
import { startParallel, type StartMode } from "@/lib/startParallel";
import { t } from "@/i18n";

type StartInput = { issueKey: string; connectionId?: number; force?: boolean; from?: string; mode?: StartMode };
type Utils = ReturnType<typeof trpc.useUtils>;

/**
 * The hole of today still open (reaching now, nothing logged or tracked in it),
 * read when Play is pressed: none while a timer runs or the week is closed.
 */
async function openGapNow(utils: Utils): Promise<TimeSpan | null> {
  const now = new Date();
  const day = startOfDay(now);
  // Read now: a time logged or a timer started a moment ago elsewhere closes the hole.
  const fresh = { staleTime: 0 };
  const timers = await utils.timers.list.fetch(undefined, fresh);
  if (timers.some(tm => tm.state === "running")) return null;
  const [week, logs, versions, ownDays] = await Promise.all([
    utils.weeks.status.fetch({ week: dayKey(day) }, fresh),
    utils.worklogs.list.fetch({ from: day.toISOString(), to: addDays(day, 1).toISOString() }, fresh),
    utils.workSchedule.list.fetch(undefined, { staleTime: 5 * 60_000 }),
    // Today's own hours may have just been changed on another device.
    utils.workSchedule.days.fetch(undefined, fresh),
  ]);
  if (week !== null) return null;
  const logged: TimeSpan[] = logs.map(w => ({ start: new Date(w.started), seconds: w.timeSpentSeconds }));
  // A paused timer's time is tracked, not a hole (as on the Dashboard), on whole minutes as its log will be.
  const paused: TimeSpan[] = timers.flatMap(tm => {
    if (!tm.pausedAt || tm.elapsedSeconds <= 0) return [];
    // With holes cut in it, its pieces: a hole is time to log.
    if (tm.pieces) return tm.pieces.map(p => ({ start: new Date(p.start), seconds: p.seconds }));
    const span = minuteSpan(new Date(tm.pausedAt), tm.elapsedSeconds);
    return span.seconds > 0 ? [{ start: span.start, seconds: span.seconds }] : [];
  });
  const gap = openGap(missingSpans(day, scheduleFor(day, versions, ownDays), [...logged, ...paused], now), now);
  // A timer paused in it (even with no time left) ends the hole there, as the server sees it.
  const lastPause = Math.max(0, ...timers.flatMap(tm => (tm.pausedAt ? [new Date(tm.pausedAt).getTime()] : [])));
  if (!gap || lastPause <= gap.start.getTime()) return gap;
  const seconds = Math.round((now.getTime() - lastPause) / 1000);
  return seconds >= 60 ? { start: new Date(lastPause), seconds } : null;
}

/**
 * Start (or resume) a timer. While other timers run, Play asks first: switch
 * (they stop, their time queued for logging in the global "Log time" dialog)
 * or run it beside them. When another device holds a timer this would stop,
 * the refusal says where and offers to take it over (it keeps its time:
 * nothing is counted twice). With a hole of today still open, Play asks
 * first: from now, or from the hole's start (`ask`: false where nobody is
 * there to answer, e.g. the tray, which then switches).
 */
export function useStartTimer(opts: { announce?: boolean; ask?: boolean } = {}) {
  const utils = trpc.useUtils();
  const m = trpc.timers.start.useMutation({
    onSuccess: (r, { issueKey }) => {
      void utils.timers.list.invalidate();
      // The timers it switched off ask to be logged (a resumed one's question ends): asked here at once,
      // from this answer, not only when the live stream (late after a sleep, reconnecting) says so.
      void utils.decisions.list.invalidate();
      if (r.tookOver) toast.success(t("ui.timer.tookOver", { key: issueKey }));
      else if (opts.announce) toast.success(t("ui.startTimer.started", { key: issueKey }));
      announceSwitched(r.switchedFromAll);
    },
    onError: (e, input) => {
      const c = timerConflictOf(e);
      void utils.timers.list.invalidate();
      if (c?.reason === "held") {
        toast.error(e.message, {
          // Taking over keeps the other device's time running: never "from" a gap then.
          action: { label: t("ui.timer.takeOver"), onClick: () => mutate({ issueKey: input.issueKey, connectionId: input.connectionId, force: true }) },
        });
        // Retry: the same issue on the same tracker, nothing to search or type again.
      } else toastError(e, { action: { label: t("common.retry"), onClick: () => send(input) } });
    },
  });
  const send = (input: StartInput) => m.mutate({ ...input, opId: newOpId(), device: thisDevice() });
  const asking = useRef(false);
  const mutate = (input: StartInput) => {
    // A second click while the first is still looking or sending: one start, one question.
    if (asking.current || (m.isPending && !input.force)) return;
    if (opts.ask === false || input.force || input.from || input.mode) return send(input);
    const target = { issueKey: input.issueKey, connectionId: input.connectionId };
    asking.current = true;
    void utils.timers.list
      .fetch(undefined, { staleTime: 0 })
      .then(timers => {
        // Others running: switch to it, or run it beside them (asked; its own timer running: nothing to ask).
        const others = timers.filter(
          tm => tm.state === "running" && !(tm.issueKey === input.issueKey && (input.connectionId === undefined || tm.connectionId === input.connectionId))
        );
        if (others.length > 0) {
          startParallel.ask({ input: target, running: others.map(o => ({ issueKey: o.issueKey, connectionId: o.connectionId, elapsedSeconds: o.elapsedSeconds })), announce: !!opts.announce });
          return;
        }
        return openGapNow(utils).then(gap => (gap ? startChoice.ask({ input: target, gap, announce: !!opts.announce }) : send(input)));
      })
      // Unknown (offline): started now, as before.
      .catch(() => send(input))
      .finally(() => {
        asking.current = false;
      });
  };
  return { mutate, isPending: m.isPending };
}
