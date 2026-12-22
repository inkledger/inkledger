import { toastError } from "@/lib/errorText";
import { newOpId } from "@/lib/timerConflict";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import {
  formatDurationLong,
  formatSeconds,
  MAX_WORKLOG_SECONDS,
  parseDurationToSeconds,
  roundToMinute,
  toLocalInputValue,
} from "@contracts/time";
import { DURATION_PRESETS } from "@/lib/jira";
import { useInvalidateWorklogs } from "@/hooks/useInvalidateWorklogs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { ToggleChip } from "@/components/app/ToggleChip";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { useBlockPlacement } from "@/hooks/useBlockPlacement";
import { useWorkSchedule } from "@/hooks/useWorkSchedule";
import { useKeepsTimeHere, useProviderName } from "@/hooks/useConnections";
import { t } from "@/i18n";
import { issueId } from "@/lib/issues";
import { useTimerActions } from "@/hooks/useTimerActions";
import { DiscardTimerDialog } from "@/components/TimerControls";
import { TimerHoles } from "@/components/TimerHoles";
import { useTimers } from "@/hooks/useTimers";
import { timerOf } from "@/lib/timerLog";
import { timerConflictOf } from "@/lib/timerConflict";
import { endedAt, MAX_PIECES, piecesOf, piecesSeconds } from "@contracts/timerCuts";
import { occupiedId, partsInput, partsLabel, type Placement } from "@contracts/placement";
import { clipStretches, FULL_BP, ownSeconds, splitOf, stretchesOf, type SplitWindow } from "@contracts/timerSplit";
import { durationInput, secondsToEnd, type TimeAs } from "@/lib/timeAs";
import { useTimeAs } from "@/hooks/useTimeAs";

export type EditableWorklog = {
  /** inkledger's id: edits go by it when known */
  id?: number;
  remoteId: string;
  timeSpentSeconds: number;
  started: Date;
  comment: string;
  /** Its connection, when known */
  connectionId?: number | null;
};

type Props = {
  issueKey: string;
  /** The issue's connection, when a key may live on two. */
  connectionId?: number;
  worklog?: EditableWorklog;
  trigger?: React.ReactNode;
  onDone?: () => void;
  /** Pre-fills the duration (e.g. from a stopped timer). */
  prefillSeconds?: number;
  /** Pre-fills the comment (e.g. the note of a stopped timer). */
  prefillComment?: string;
  /** Pre-fills the start (e.g. a gap of the day). */
  prefillStart?: Date;
  /** Logging a stopped timer: the server clears the timer once saved. */
  fromTimer?: boolean;
  /** When the timer was stopped: the block ends there (and on that day). */
  endAt?: Date;
  /** Day to log on (default today, or the day of `endAt` / `prefillStart`). */
  day?: Date;
  /** Timer whose time this is (away time): its span is not a collision. */
  excludeTimer?: string;
  /** Controlled open state (optional; dialog is uncontrolled otherwise). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Custom dialog title (default: "Log time · KEY") */
  title?: string;
  /** Label of the dismiss button (default: "Cancel") */
  cancelLabel?: string;
  /** A timer's question: another interval of the issue, typed by hand, instead (the question stays). */
  onAnother?: () => void;
  /**
   * The question this dialog answers, shown on every page of the user
   * (contracts/decisions): its draft is theirs, the first answer wins.
   */
  shared?: SharedLog;
};

/** A log dialog shown on every page: one draft for all, opened at the same moment. */
export type SharedLog = {
  decision: { id: string; revision: number };
  /** When it was asked (server time): placement is the same on every page. */
  openedAt: Date;
  /** The comment as typed on any page; `onComment` sends this page's typing. */
  comment: string;
  onComment: (comment: string) => void;
};

export function LogTimeDialog({
  trigger,
  open: controlledOpen,
  onOpenChange,
  ...form
}: Props) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (o: boolean) => {
    setInternalOpen(o);
    onOpenChange?.(o);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent>
        {/* Mounted only while open: every opening starts from fresh values. */}
        <LogTimeForm {...form} onClose={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function LogTimeForm({
  issueKey,
  connectionId,
  worklog,
  prefillSeconds,
  prefillComment,
  prefillStart,
  fromTimer = false,
  endAt,
  day,
  excludeTimer,
  onDone,
  onClose,
  title,
  cancelLabel,
  shared,
  onAnother,
}: Omit<Props, "trigger" | "open" | "onOpenChange"> & { onClose: () => void }) {
  const id = useId();
  const invalidate = useInvalidateWorklogs();
  const conn = connectionId ?? worklog?.connectionId;
  const provider = useProviderName(conn);
  // A tracker that keeps no time (GitHub): the entry stays here, said as such.
  const here = useKeepsTimeHere(conn);
  const [timeSpent, setTimeSpent] = useState(() =>
    worklog
      ? durationInput(worklog.timeSpentSeconds)
      : prefillSeconds
        ? durationInput(prefillSeconds)
        : ""
  );
  // A start chosen by hand (or given: edit, a hole, away time).
  const [started, setStarted] = useState(() =>
    worklog
      ? toLocalInputValue(new Date(worklog.started))
      : prefillStart
        ? toLocalInputValue(prefillStart)
        : ""
  );
  // Otherwise the block is placed by the shared rule: it ends now (or at the
  // timer stop), never over time already logged. Frozen at opening, so the
  // field does not move while typing.
  const [openedAt] = useState(() => shared?.openedAt ?? new Date());
  // A timer run beside others: their time together is shared out by the percentages given here
  // (contracts/timerSplit.ts), each defaulting to what the others' logs left.
  const splitRead = trpc.timers.split.useQuery(
    { issueKey, connectionId, until: (endAt ?? openedAt).toISOString() },
    { enabled: fromTimer && !worklog, staleTime: Infinity, refetchOnWindowFocus: false }
  );
  // The timer as last read. Gone meanwhile (logged, its answer lost): kept as it was, for the retry to be the same log.
  const [read, setRead] = useState(splitRead.data);
  if (splitRead.data && splitRead.data !== read && (!read || splitRead.data.epoch !== null)) setRead(splitRead.data);
  // Changed since (a hole cut here or on another device): read again, never logged as it was.
  const { timers } = useTimers();
  const timer = fromTimer && !worklog ? timerOf(timers, { key: issueKey, connectionId }) : undefined;
  const behind = !!timer && read != null && read.epoch !== null && timer.epoch > read.epoch;
  const { refetch: rereadSplit } = splitRead;
  useEffect(() => {
    if (behind) void rereadSplit();
  }, [behind, timer?.epoch, rereadSplit]);
  // Once holes were cut in it, its time is the one read with them (also after the last goes), not the one it was asked with.
  const [everCut, setEverCut] = useState(false);
  const hasCuts = !!read && read.cuts.length > 0;
  if (hasCuts && !everCut) setEverCut(true);
  const stretches = useMemo(
    () => (read ? stretchesOf(read.target, read.runs, read.shares) : null),
    [read]
  );
  const [percents, setPercents] = useState<Record<string, string>>({});
  const given: Record<string, number> = {};
  for (const [key, typed] of Object.entries(percents)) {
    const n = Number(typed.replace(",", "."));
    if (typed.trim() !== "" && Number.isFinite(n) && n >= 0 && n <= 100) given[key] = (n * FULL_BP) / 100;
  }
  const split = stretches && read ? splitOf(read.target, stretches, given, read.trackedSeconds, hasCuts ? MAX_PIECES : undefined) : null;
  // The whole timer's split: it ran beside others.
  const sharedTimer = split && split.groups.length > 0 ? split : null;
  // Holes cut in a timer that ran alone: what is left, one worklog per piece.
  const ownPieces = hasCuts && read && !sharedTimer ? piecesOf(read.runs.filter(x => x.timer === read.target && !x.logged), []) : [];
  const cutPieces = ownPieces.length > 0 ? ownPieces : null;
  /** What the timer has to log (whole minutes). */
  const tracked = cutPieces ? piecesSeconds(cutPieces) : everCut && read ? roundToMinute(read.trackedSeconds) : prefillSeconds;
  // The duration follows "To log" until typed by hand.
  const [durationEdited, setDurationEdited] = useState(false);
  // A stopped timer logged shorter: its rest is dropped unless kept to log later.
  const [keepRest, setKeepRest] = useState(false);
  const placementDay =
    day ?? endAt ?? prefillStart ?? (worklog ? new Date(worklog.started) : undefined);
  const placement = useBlockPlacement(placementDay, {
    excludeTimer: fromTimer ? issueId({ key: issueKey, connectionId }) : excludeTimer,
    shared: sharedTimer?.groups.flatMap(g => g.others),
  });
  /** Editing: the start field was changed by hand (else keep the original). */
  const [startedEdited, setStartedEdited] = useState(false);
  const [startedTouched, setStartedTouched] = useState(
    !!worklog || !!prefillStart
  );
  // The start typed or pinned by the user (not given): with a timer run beside others, it picks the interval logged.
  const [startChosen, setStartChosen] = useState(false);
  // A duration or an end typed by the user (not set by switching between the two): with a timer
  // run beside others, these and a start typed pick the interval logged; a switch alone does not.
  const [userDuration, setUserDuration] = useState(false);
  const [userEnd, setUserEnd] = useState(false);
  // The time as a typed duration, or as an end time after the start (src/lib/timeAs.ts).
  const timeAs = useTimeAs({
    pinStart: start => {
      setStarted(start);
      setStartedTouched(true);
    },
    toDuration: s => {
      setTimeSpent(durationInput(s));
      setDurationEdited(true);
    },
  });
  const { mode, end: endTyped, setEnd: setEndTyped, pending: endPending } = timeAs;
  const [ownComment, setOwnComment] = useState(
    worklog?.comment ?? prefillComment ?? ""
  );
  // Shared: the comment is the question's draft, typed on any page.
  const comment = shared ? shared.comment : ownComment;
  const setComment = shared ? shared.onComment : setOwnComment;
  // A stopped timer's dialog closed without logging (Later, Esc, outside): what was
  // typed stays as the timer's note, so the next opening has it back.
  const utils = trpc.useUtils();
  const typed = useRef(comment);
  const settled = useRef(false);
  const closed = useRef(false);
  const keepNote = () => {
    const note = typed.current.slice(0, 500);
    // Shared, the draft stays with the question on the server: nothing to keep here.
    if (shared || !fromTimer || settled.current || note === (prefillComment ?? "")) return;
    void utils.client.timers.setNote
      .mutate({ issueKey, connectionId: connectionId ?? undefined, note })
      .then(() => utils.timers.list.invalidate())
      .catch(() => {
        // The timer went meanwhile (logged elsewhere, discarded): nothing to keep the note on.
      });
  };
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      keepNote();
    };
  },
    // Once, on close: the refs carry the latest values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // A typed "1d" is the work schedule's day (of the day being logged).
  const { targetFor } = useWorkSchedule();
  // An untouched duration is the stored one: the field shows whole minutes,
  // and saving its rounding would change an edit of the comment alone.
  const byEnd = mode === "end";
  // By end, the start is the one in its field (fixed when the end was chosen).
  const endSeconds = byEnd ? secondsToEnd(started, endTyped) : null;
  const endBeforeStart = endSeconds !== null && endSeconds <= 0;
  const daySeconds = targetFor(placementDay ?? (started ? new Date(started) : openedAt));
  // A timer run beside others, logged for an interval the user picked (a start, an end or a
  // duration typed): the interval is all its own, logged as given (its share of the time with
  // others in there is 100 %, theirs goes), the rest dropped or kept as a single timer's.
  // Untouched, all of it where it ran, shared out by the percentages.
  // Where the timer's time ends: its last run (the stop, else when the dialog opened, may be later).
  const lastRan = stretches ? Math.max(...[...stretches.alone, ...stretches.stretches].map(x => x.end)) : -Infinity;
  const until = Number.isFinite(lastRan) ? lastRan : read ? new Date(read.until).getTime() : null;
  const picked = !!sharedTimer && (userDuration || startChosen || (byEnd && userEnd));
  // A start or a duration typed: one block as typed, over the holes. An end alone only ends the pieces there.
  const byHand = userDuration || startChosen;
  const pieceEnd = cutPieces && !byHand && userEnd && endTyped ? new Date(endTyped).getTime() : null;
  const cutNow = !cutPieces || byHand ? null : pieceEnd !== null ? endedAt(cutPieces, pieceEnd) : byEnd && userEnd ? [] : cutPieces;
  const cutByHand = !!cutPieces && byHand;
  const endOnly = picked && hasCuts && !byHand;
  const typedSeconds = userDuration ? parseDurationToSeconds(timeSpent, { daySeconds }) : null;
  const startMs = started ? new Date(started).getTime() : null;
  const window: SplitWindow | null = !picked || until === null
    ? null
    : byEnd
      ? startMs !== null && endSeconds !== null && endSeconds > 0
        ? { from: startMs, to: startMs + endSeconds * 1000 }
        : null
      : userDuration
        ? typedSeconds && typedSeconds > 0
          ? startedTouched && startMs !== null
            ? { from: startMs, to: startMs + typedSeconds * 1000 }
            : { from: until - typedSeconds * 1000, to: until }
          : null
        : startMs !== null
          ? { from: startMs, to: until }
          : null;
  const inWindow = window && stretches ? clipStretches(stretches, window) : null;
  const windowSplit = inWindow && read ? splitOf(read.target, inWindow, {}, ownSeconds(inWindow), hasCuts ? MAX_PIECES : undefined) : null;
  // What the dialog shows and logs of the shared time: the interval's, or all of it.
  const sharing = windowSplit ?? sharedTimer;
  // An interval with none of the timer's time in it: nothing to log.
  const emptyWindow = !!windowSplit && windowSplit.toLogSeconds <= 0;
  // A duration typed by hand counts (beside others, only one the user typed: a switch's follows the split).
  const durationTyped = sharedTimer || cutPieces ? userDuration : durationEdited;
  const timeShown = durationTyped
    ? timeSpent
    : sharing
      ? durationInput(sharing.toLogSeconds)
      : cutNow && cutNow.length > 0
        ? durationInput(piecesSeconds(cutNow))
        : everCut && tracked
          ? durationInput(tracked)
          : timeSpent;
  // Picked, the time is the one given: start to end, or the duration typed (else its time from the start).
  const parsed = cutNow
    ? piecesSeconds(cutNow) || null
    : picked
    ? !windowSplit || emptyWindow
      ? null
      : endOnly
        ? windowSplit.toLogSeconds
      : byEnd
        ? endSeconds
        : userDuration
          ? typedSeconds
          : windowSplit.toLogSeconds
    : // Beside others with nothing picked, End time shows the timer's span: what it logs is the split's.
      byEnd && !sharedTimer
      ? endSeconds !== null && endSeconds > 0
        ? endSeconds
        : null
      : worklog && timeShown === durationInput(worklog.timeSpentSeconds)
        ? worklog.timeSpentSeconds
        : parseDurationToSeconds(timeShown, { daySeconds });
  const tooLong = !!parsed && parsed > MAX_WORKLOG_SECONDS;
  const invalid =
    emptyWindow ||
    (byEnd
      ? endTyped !== "" && !!started && (!parsed || tooLong)
      : timeShown.trim().length > 0 && (!parsed || parsed <= 0 || tooLong));

  const changeDuration = (value: string) => {
    setDurationEdited(true);
    setUserDuration(true);
    setTimeSpent(value);
  };
  const seconds = parsed && parsed > 0 ? parsed : (endPending ?? tracked ?? 3600);
  // Shared out as it ran: placed where its part of the time together sits, tiled with the others' parts
  // (of the interval, when one ends at the stop by a duration typed).
  // Untouched only: time set by the user is one block, exactly the interval (as the server takes it).
  // Holes cut in it stay out when only its end is typed.
  const placedPieces = cutNow ?? ((!picked || endOnly) && !durationTyped ? sharing?.pieces : null);
  const pieces = placedPieces && placedPieces.length > 0 ? placedPieces.map(p => ({ start: new Date(p.start), seconds: p.seconds })) : null;
  // A start pinned by a switch alone, beside others with nothing picked, is not one placed by hand.
  const placedByHand = startedTouched && (cutPieces ? cutByHand : !sharedTimer || (picked && !endOnly));
  const auto: Placement | null = placedByHand
    ? null
    : pieces
      ? { ok: true, start: pieces[0].start, ...(pieces.length > 1 ? { parts: pieces } : {}) }
      : picked && window
      ? { ok: true, start: new Date(window.from) }
      : cutPieces && !cutByHand
      ? { ok: true, start: new Date(cutPieces[0].start) }
      : placement.ready
        ? placement.place(seconds, { now: openedAt, endAt, tracked: fromTimer ? tracked : undefined })
        : null;
  const startedShown = placedByHand
    ? started
    : auto?.ok
      ? toLocalInputValue(auto.start)
      : "";
  // Placed around the day's break: one worklog per piece. A start chosen by hand is one piece.
  const parts = !placedByHand && auto?.ok ? auto.parts : undefined;
  // A timer run beside others, by end: from its interval's start (else where it first ran) to
  // its end (else its stop), in whole minutes around it: switching alone trims nothing.
  const firstRan = stretches ? Math.min(...[...stretches.alone, ...stretches.stretches].map(x => x.start)) : Infinity;
  const span = window ?? (until !== null && Number.isFinite(firstRan) ? { from: firstRan, to: until } : null);
  const spanFrom = span && Math.floor(span.from / 60_000) * 60_000;
  // Back to a duration, a timer run beside others keeps its interval: the duration is its length (what it logs may be less).
  const switchMode = (next: TimeAs) => {
    timeAs.switchTo(next, shown, sharedTimer && window ? Math.round((window.to - window.from) / 1000) : parsed);
    // An interval picked stays picked across the switch: its length as the duration, its end as the end.
    if (picked || cutByHand) {
      setUserDuration(true);
      setUserEnd(true);
    }
  };
  /** Back to the timer untouched: its time as it ran. */
  const untouch = () => {
    setDurationEdited(false);
    setUserDuration(false);
    setUserEnd(false);
    setStartChosen(false);
    setStartedEdited(false);
    setStartedTouched(!!worklog || !!prefillStart);
    timeAs.reset();
  };
  // What a stopped timer logged shorter leaves (whole minutes): dropped, or kept to log later.
  // Beside others, the time it ran outside the interval (a share below 100 % is no rest).
  const restSeconds =
    !fromTimer || worklog
      ? 0
      : sharedTimer
        ? inWindow && windowSplit && read && parsed
          ? Math.round((read.trackedSeconds - ownSeconds(inWindow)) / 60) * 60
          : 0
        : tracked && parsed && parsed > 0
          ? Math.round((tracked - parsed) / 60) * 60
          : 0;
  const hasRest = restSeconds >= 60;
  // Editing without touching time or duration: what Jira has stays as is.
  const unchangedEdit =
    !!worklog && !startedEdited && parsed === worklog.timeSpentSeconds;
  // Time over time already logged: a warning by default (parallel work),
  // refused only with the "block" policy. A start nobody could place is
  // always needed from the user.
  const overlapPolicy =
    trpc.settings.get.useQuery(undefined, { staleTime: 60_000 }).data
      ?.overlapPolicy ?? "warn";
  const overlap =
    auto && !auto.ok
      ? null
      : startedShown && parsed && parsed > 0 && !unchangedEdit
        ? (parts ?? [{ start: new Date(startedShown), seconds: parsed }])
            .map(block =>
              placement.conflictOf(block, worklog && occupiedId({ connectionId: conn ?? null, remoteId: worklog.remoteId }))
            )
            .find(m => m !== null) ?? null
        : null;
  const conflict =
    auto && !auto.ok
      ? t("ui.logTime.pickStart", { reason: auto.reason })
      : overlap && overlapPolicy === "block"
        ? overlap
        : null;
  const overlapWarning =
    overlap && !conflict ? t("ui.logTime.overlapWarning", { message: overlap }) : null;
  const waiting = !worklog && (!placement.ready || (fromTimer && splitRead.isPending) || (behind && splitRead.isFetching));
  // From the first piece's start to the last one's end.
  const cutSpan = cutPieces && !cutByHand ? (cutNow && cutNow.length > 0 ? cutNow : cutPieces) : null;
  const cutSpanEnd = cutSpan && cutSpan[cutSpan.length - 1].start + cutSpan[cutSpan.length - 1].seconds * 1000;
  const shown =
    cutSpan && cutSpanEnd !== null
      ? { start: toLocalInputValue(new Date(cutSpan[0].start)), placed: !waiting, seconds: (cutSpanEnd - cutSpan[0].start) / 1000 }
      : sharedTimer && span && spanFrom !== null
      ? { start: toLocalInputValue(new Date(spanFrom)), placed: !waiting, seconds: Math.ceil((span.to - spanFrom) / 60_000) * 60 }
      : { start: startedShown, placed: !waiting, seconds };
  timeAs.settle(byEnd, shown);
  // The end follows the holes until typed.
  const endShown = cutSpanEnd !== null && !userEnd && endTyped ? toLocalInputValue(new Date(cutSpanEnd)) : endTyped;

  const onSuccess = () => {
    toast.success(
      here
        ? worklog
          ? t("ui.logTime.updatedHere")
          : t("ui.logTime.loggedHere")
        : worklog
          ? t("ui.logTime.updated", { provider })
          : t("ui.logTime.logged", { provider })
    );
    invalidate();
    onClose();
    onDone?.();
  };
  // One log asked for: a retry (a lost answer, a second Enter) is answered, not logged twice.
  const opId = useRef(newOpId());
  const onError = (e: unknown) => {
    settled.current = false;
    // Closed while the log was on its way: the note it carried is kept as on any close.
    if (closed.current) keepNote();
    // Refused with an answer, holes cut in it: some pieces may be logged. What is left is read
    // again, and logging it is another log (a lost answer keeps its id: the retry is answered).
    if (everCut && (e as { data?: unknown }).data) {
      opId.current = newOpId();
      void utils.timers.list.invalidate();
      void rereadSplit();
    } else if (timerConflictOf(e)) void utils.timers.list.invalidate();
    toastError(e);
  };
  const create = trpc.worklogs.create.useMutation({ onSuccess, onError });
  const update = trpc.worklogs.update.useMutation({ onSuccess, onError });
  const pending = create.isPending || update.isPending;
  const timerActions = useTimerActions(issueKey, connectionId);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const discardTimer = () => {
    settled.current = true;
    timerActions.discard({
      onSuccess: onClose,
      onError: () => {
        settled.current = false;
      },
    });
  };
  const canSubmit =
    !pending &&
    !waiting &&
    !conflict &&
    !!parsed &&
    parsed > 0 &&
    !tooLong &&
    !!startedShown;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    // An untouched start is sent as stored: the minute-precision field would
    // otherwise round it, or shift it by an hour on the DST change night.
    const keepStart = worklog && !startedEdited;
    const payload = {
      seconds: parsed,
      started: keepStart
        ? new Date(worklog.started).toISOString()
        : // An interval picked and placed for the user: its exact start (the field shows whole minutes).
          picked && window && !placedByHand && !endOnly
          ? new Date(window.from).toISOString()
          : new Date(startedShown).toISOString(),
      comment,
    };
    if (worklog)
      update.mutate({
        ...payload,
        ...(worklog.id !== undefined
          ? { id: worklog.id }
          : { issueKey, remoteId: worklog.remoteId, connectionId: conn ?? undefined }),
      });
    else {
      settled.current = true;
      // The timer as this page saw it: logged meanwhile from another device, this log is refused.
      // With its holes: as it was read with them, so never logged without one cut meanwhile.
      const timerEpoch = fromTimer
        ? (everCut ? read?.epoch : null) ?? utils.timers.list.getData()?.find(x => x.issueKey === issueKey && (connectionId === undefined || x.connectionId === connectionId))?.epoch
        : undefined;
      create.mutate({
        ...payload,
        issueKey,
        connectionId,
        fromTimer,
        opId: opId.current,
        ...(timerEpoch !== undefined ? { timerEpoch } : {}),
        ...(hasRest && keepRest ? { keepRest: true } : {}),
        ...(shared ? { decision: shared.decision } : {}),
        parts: parts && partsInput(parts, parsed),
        ...(sharedTimer && read
          ? {
              split: {
                until: new Date(read.until).toISOString(),
                // An interval picked is all this timer's: its whole share there.
                shares: sharedTimer.groups.map(g => ({ with: g.others, bp: window ? FULL_BP : Math.round(g.bp) })),
                ...(window ? { window: { from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString() } } : {}),
              },
            }
          : // Its pieces ended earlier: what it ran after that end is the rest, with the holes in it.
            read && pieceEnd !== null && hasRest && Number.isFinite(firstRan)
            ? { split: { until: new Date(read.until).toISOString(), shares: [], window: { from: new Date(firstRan).toISOString(), to: new Date(pieceEnd).toISOString() } } }
            : {}),
      });
    }
  };

  return (
    <form onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>
          {title ??
            t(worklog ? "ui.logTime.titleEdit" : "ui.logTime.titleNew", {
              key: issueKey,
            })}
        </DialogTitle>
        <DialogDescription>
          {here ? t("ui.logTime.descriptionHere", { provider }) : t("ui.logTime.description", { provider })}
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 py-4">
        {timer && (
          <div className="border-b pb-4">
            <TimerHoles timer={timer} hint={false} />
          </div>
        )}
        {sharing && (
          <SplitSection
            id={id}
            split={sharing}
            keyOf={timer => timer.slice(timer.indexOf(":") + 1)}
            percents={picked ? {} : percents}
            toLogSeconds={picked && parsed ? parsed : sharing.toLogSeconds}
            picked={picked}
            onPercent={(key, value) => {
              // A percentage typed shares the time out again: back to the timer untouched.
              if (picked) untouch();
              setPercents(p => ({ ...p, [key]: value }));
            }}
          />
        )}
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* By end time it is worked out (shown below), its field under the start's. */}
            <Label htmlFor={byEnd ? undefined : `${id}-time`}>{t("ui.logTime.timeSpent")}</Label>
            <SegmentedControl
              label={t("ui.logTime.mode")}
              value={mode}
              onChange={switchMode}
              options={[
                { value: "duration", label: t("ui.logTime.byDuration") },
                { value: "end", label: t("ui.logTime.byEnd") },
              ]}
            />
          </div>
          {!byEnd && (
            <>
              <Input
                id={`${id}-time`}
                placeholder={t("ui.logTime.timePlaceholder")}
                value={timeShown}
                onChange={e => changeDuration(e.target.value)}
                aria-invalid={invalid}
                aria-describedby={`${id}-time-hint`}
                autoFocus
              />
              <div
                className="connected flex-wrap"
                role="group"
                aria-label={t("ui.logTime.presets")}
              >
                {DURATION_PRESETS.map(p => (
                  <ToggleChip
                    key={p}
                    pressed={timeShown === p}
                    onClick={() => changeDuration(p)}
                  >
                    {p}
                  </ToggleChip>
                ))}
              </div>
            </>
          )}
          <p
            id={`${id}-time-hint`}
            aria-live={byEnd ? "polite" : undefined}
            className={cn(
              "text-body-sm",
              invalid ? "text-danger" : "text-muted-foreground"
            )}
          >
            {tooLong
              ? t("ui.logTime.tooLong")
              : emptyWindow
                ? t("ui.logTime.split.outside")
                : invalid
                ? byEnd && (endBeforeStart || cutNow?.length === 0)
                  ? t("ui.logTime.endBeforeStart")
                  : t("ui.logTime.badFormat")
                : parsed && parsed > 0
                  ? `= ${formatSeconds(parsed, { days: false })}`
                  : byEnd
                    ? " "
                    : t("ui.logTime.units")}
          </p>
          {hasCuts && byHand && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="min-w-0 flex-1 basis-48 text-body-sm text-warning">
                {t("ui.timer.holes.ignored")}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={untouch}>
                {t("ui.timer.holes.follow")}
              </Button>
            </div>
          )}
          {hasRest && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-body-sm text-muted-foreground">
                {t("ui.logTime.rest.left", { duration: formatDurationLong(restSeconds) })}
              </p>
              <SegmentedControl
                label={t("ui.logTime.rest.choice")}
                value={keepRest ? "keep" : "discard"}
                onChange={v => setKeepRest(v === "keep")}
                options={[
                  { value: "discard", label: t("ui.logTime.rest.discard") },
                  { value: "keep", label: t("ui.logTime.rest.keep") },
                ]}
              />
            </div>
          )}
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${id}-started`}>{t("ui.logTime.start")}</Label>
          <Input
            id={`${id}-started`}
            type="datetime-local"
            value={startedShown}
            aria-invalid={!!conflict || undefined}
            aria-describedby={`${id}-started-hint`}
            onChange={e => {
              if (endShown !== endTyped) setEndTyped(endShown);
              setStartedTouched(true);
              setStartedEdited(true);
              setStartChosen(true);
              setStarted(e.target.value);
            }}
          />
          {byEnd && (
            <>
              <Label htmlFor={`${id}-end`} className="mt-2">
                {t("ui.logTime.end")}
              </Label>
              <Input
                id={`${id}-end`}
                type="datetime-local"
                value={endShown}
                onChange={e => {
                  setUserEnd(true);
                  setEndTyped(e.target.value);
                }}
                aria-invalid={invalid}
                aria-describedby={`${id}-time-hint`}
              />
            </>
          )}
          <p
            id={`${id}-started-hint`}
            role={conflict || overlapWarning || (waiting && placement.error) ? "alert" : undefined}
            className={cn(
              "text-body-sm",
              conflict || (waiting && placement.error)
                ? "text-danger"
                : overlapWarning
                  ? "text-warning"
                  : "text-muted-foreground"
            )}
          >
            {conflict ??
              overlapWarning ??
              (waiting
                ? placement.error
                  ? t("ui.logTime.placementFailed")
                  : t("ui.logTime.computing")
                : pieces && !placedByHand
                  ? t(hasCuts ? "ui.timer.holes.placed" : "ui.logTime.split.placed", { parts: partsLabel(pieces) })
                  : parts
                  ? t("ui.logTime.splitAroundBreak", { parts: partsLabel(parts) })
                  : !placedByHand && auto?.ok && auto.overBreak
                    ? t("ui.logTime.overBreak")
                    : !placedByHand && startedShown
                      ? endAt
                        ? fromTimer
                          ? t("ui.logTime.endsAtStop")
                          : t("ui.logTime.endsBeforeTimer")
                        : t("ui.logTime.endsNow")
                      : "\u00a0")}
          </p>
          {waiting && placement.error && (
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={placement.retry}>
              {t("common.retry")}
            </Button>
          )}
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${id}-comment`}>{t("ui.logTime.comment")}</Label>
          <Textarea
            id={`${id}-comment`}
            placeholder={t("ui.logTime.commentPlaceholder")}
            value={comment}
            onChange={e => {
              typed.current = e.target.value;
              setComment(e.target.value);
            }}
            rows={3}
          />
        </div>
      </div>
      <DialogFooter className="sm:flex-wrap">
        {/* A timer started by mistake: gone from here, without logging its time. */}
        {fromTimer && (
          <Button
            type="button"
            variant="ghost"
            className="text-danger sm:mr-auto"
            disabled={pending || timerActions.pending}
            onClick={() => setConfirmingDiscard(true)}
          >
            {t("ui.logTime.discardTimer")}
          </Button>
        )}
        {onAnother && (
          <Button type="button" variant="ghost" disabled={pending} onClick={onAnother}>
            {t("ui.logTime.another")}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {cancelLabel ?? t("common.cancel")}
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {pending
            ? t("common.saving")
            : waiting
              ? t("ui.logTime.calc")
              : worklog
                ? t("ui.logTime.update")
                : t("ui.logTime.log")}
        </Button>
      </DialogFooter>
      {fromTimer && (
        <DiscardTimerDialog
          issueKey={issueKey}
          connectionId={connectionId}
          open={confirmingDiscard}
          onOpenChange={setConfirmingDiscard}
          onConfirm={discardTimer}
        />
      )}
    </form>
  );
}

/**
 * The time a timer ran beside others: alone, then a row per set of timers it
 * ran with (its percentage of that time, typed), then what it logs. Above
 * 100 % together with the others' logs: said, not refused (counted twice).
 */
function SplitSection({
  id,
  split,
  keyOf,
  percents,
  toLogSeconds,
  picked,
  onPercent,
}: {
  id: string;
  split: NonNullable<ReturnType<typeof splitOf>>;
  keyOf: (timer: string) => string;
  percents: Record<string, string>;
  /** What is logged: the time given, when an interval is picked */
  toLogSeconds: number;
  /** An interval picked: all of it this timer's, the others keep their time outside it */
  picked: boolean;
  onPercent: (key: string, value: string) => void;
}) {
  const minutes = (seconds: number) => formatDurationLong(Math.round(seconds / 60) * 60);
  return (
    <section aria-labelledby={`${id}-split`} className="grid gap-2 border-b pb-4">
      <h3 id={`${id}-split`} className="text-body-sm font-medium">
        {t("ui.logTime.split.title")}
      </h3>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 text-body-sm tabular">
        <span className="text-muted-foreground">{t("ui.logTime.split.alone")}</span>
        <span className="text-right">{minutes(split.aloneSeconds)}</span>
        {split.groups.map(g => {
          const keys = g.others.map(keyOf).join(", ");
          return (
            <div key={g.key} className="col-span-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t("ui.logTime.split.with", { keys, duration: minutes(g.seconds) })}
              </span>
              <span className="flex items-center gap-1.5">
                <Input
                  inputMode="decimal"
                  className="w-16 text-right"
                  aria-label={t("ui.logTime.split.shareFor", { keys, duration: minutes(g.seconds) })}
                  value={percents[g.key] ?? String(Math.round(g.defaultBp / 100))}
                  onChange={e => onPercent(g.key, e.target.value)}
                />
                <span aria-hidden>%</span>
                <span className="w-20 text-right text-muted-foreground" aria-live="polite">
                  → {minutes(g.shareSeconds)}
                </span>
              </span>
            </div>
          );
        })}
        <span className="border-t pt-2 font-medium">{t("ui.logTime.split.toLog")}</span>
        <span className="border-t pt-2 text-right font-medium" aria-live="polite">
          {minutes(toLogSeconds)}
        </span>
      </div>
      {picked && <p className="text-body-sm text-muted-foreground">{t("ui.logTime.split.picked")}</p>}
      {split.overBp > FULL_BP && (
        <p role="status" className="text-body-sm text-warning">
          {t("ui.logTime.split.over", { percent: Math.round(split.overBp / 100) })}
        </p>
      )}
    </section>
  );
}
