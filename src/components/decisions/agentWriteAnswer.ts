import { useState } from "react";
import {
  MAX_WORKLOG_SECONDS,
  formatDate,
  formatDuration,
  formatSeconds,
  hhmm,
  parseDurationToSeconds,
} from "@contracts/time";
import { leftWithNothing, switchEarliest } from "@contracts/timerSwitch";
import { trpc } from "@/lib/trpc";
import { useInvalidateWorklogs } from "@/hooks/useInvalidateWorklogs";
import { t } from "@/i18n";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../api/router";
import { announceCreated } from "./createdToast";
import { createdIssueOf } from "./createdIssue";

/** A question of decisions.list; here one of kind "agent-write". */
export type AgentWriteView =
  inferRouterOutputs<AppRouter>["decisions"]["list"][number];

export const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;

/**
 * Answering a coding agent's write (api/agent/writeRequests.ts): the text as asked (the comment, or
 * the one after a move), what the user typed over it, approve (the text sent only when changed) and
 * reject. A failed or uncertain write says so in a toast; a refusal (answered elsewhere: CONFLICT)
 * stays in `failed`. Its own hook so the place that draws it knows when it is busy (a dialog may not
 * close then).
 */
export function useAgentWriteAnswer(d: AgentWriteView) {
  const utils = trpc.useUtils();
  const timeChangedHere = useInvalidateWorklogs();
  const done = () => void utils.decisions.list.invalidate();
  // A new issue shows in the lists at once (the catalogue has it: api/routers/issues.ts createIn).
  const listsChanged = () =>
    void Promise.all([utils.issues.invalidate(), utils.work.invalidate()]);
  const approve = trpc.decisions.approveAgentWrite.useMutation({
    onSettled: done,
    onSuccess: s => {
      // Logged time moved: every view of it on this page (the others hear of it: AgentWriteHost).
      if (isWorklogWrite(s.write)) timeChangedHere();
      if (s.status === "failed")
        toast.error(t("ui.agentWrite.failed", { error: s.error ?? "" }));
      else if (s.status === "unknown")
        toast.warning(t("ui.agentWrite.unknown", { error: s.error ?? "" }));
      else if (typeof s.result?.commentError === "string")
        toast.warning(
          t("ui.agentWrite.commentFailed", { error: s.result.commentError })
        );
      else if (s.write === "create" && s.status === "done") {
        const made = createdIssueOf(s.result, s.issueKey);
        if (made) announceCreated(s.requestId, made);
        else toast.success(t("ui.agentWrite.created", { key: s.issueKey }));
        listsChanged();
      } else if (
        s.write === "worklog" &&
        s.status === "done" &&
        typeof s.result?.seconds === "number"
      )
        toast.success(
          t("ui.agentWrite.logged", {
            duration: formatDuration(s.result.seconds),
            key: s.issueKey,
          })
        );
      else if (s.write === "worklog-edit" && s.status === "done")
        toast.success(
          t(
            s.result?.sync === "pending"
              ? "ui.agentWrite.worklogEditedPending"
              : "ui.agentWrite.worklogEdited",
            {
              key: s.issueKey,
              ...worklogSpan(s.result?.started, s.result?.seconds),
            }
          )
        );
      else if (s.write === "worklog-delete" && s.status === "done")
        toast.success(
          t(
            s.result?.sync === "pending"
              ? "ui.agentWrite.worklogDeletedPending"
              : "ui.agentWrite.worklogDeleted",
            {
              key: s.issueKey,
              duration: worklogSpan(undefined, s.result?.seconds).duration,
            }
          )
        );
      else if (s.write === "timer-start" && s.status === "done")
        toast.success(
          t(
            s.result?.status === "started"
              ? "ui.agentWrite.timerStarted"
              : s.result?.status === "paused"
                ? "ui.agentWrite.timerWasPaused"
                : "ui.agentWrite.timerFollowed",
            { key: s.issueKey }
          )
        );
      else if (s.write === "version" && s.status === "done")
        toast.success(
          t(
            s.result?.created === true
              ? "ui.agentWrite.versionCreated"
              : "ui.agentWrite.versionSet",
            {
              version:
                typeof s.result?.version === "string" ? s.result.version : "",
              key: s.issueKey,
            }
          )
        );
      else if (s.write === "attachment" && s.status === "done") {
        toast.success(
          t("ui.agentWrite.attached", {
            name: str(s.result?.name),
            key: s.issueKey,
          })
        );
        // The issue's page, if open, shows it among its files.
        void utils.issues.invalidate();
      } else if (s.write === "timer-stop" && s.status === "done")
        toast.success(
          t(
            s.result?.status === "stopped"
              ? "ui.agentWrite.timerStopped"
              : "ui.agentWrite.timerLetGo",
            { key: s.issueKey }
          )
        );
    },
  });
  const reject = trpc.decisions.rejectAgentWrite.useMutation({
    onSettled: done,
  });
  const p = d.payload;
  const isComment = p.write === "comment";
  const isCreate = p.write === "create";
  const isWorklogEdit = p.write === "worklog-edit";
  const isWorklogDelete = p.write === "worklog-delete";
  // Time on the card, to log or to correct: its start, length and comment are the user's to change.
  const isWorklog = p.write === "worklog" || isWorklogEdit;
  const isTimerStart = p.write === "timer-start";
  const isTimerStop = p.write === "timer-stop";
  const isTimer = isTimerStart || isTimerStop;
  const isTransition = p.write === "transition";
  // A tie or a watcher (link, unlink, parent, watcher): nothing on the card to change.
  const isTie = isTieWrite(p.write);
  const isVersion = p.write === "version";
  const isAttachment = p.write === "attachment";
  // A write this app doesn't know (a newer server's): shown, never approvable here.
  const isUnknown =
    !isComment &&
    !isCreate &&
    !isWorklog &&
    !isWorklogDelete &&
    !isTimer &&
    !isVersion &&
    !isAttachment &&
    !isTransition &&
    !isTie;
  // A release version: the name as typed, and what it is in the project now (read again as it is typed).
  const [versionName, setVersionName] = useState(str(p.name));
  const versionsRead = trpc.issues.versions.useQuery(
    {
      key: str(p.issueKey),
      ...(typeof p.connectionId === "number"
        ? { connectionId: p.connectionId }
        : {}),
    },
    { enabled: isVersion, staleTime: 30_000, retry: 1 }
  );
  // Not read (the tracker refused or is away): the card says so and the server decides on approval.
  const versionState = versionsRead.isError
    ? ("unread" as const)
    : versionStateOf(versionsRead.data, versionName);
  // A move: where the issue is on its tracker now, read when the card shows; until then, or unread, as asked.
  const statusRead = trpc.issues.statusNow.useQuery(
    {
      key: str(p.issueKey),
      ...(typeof p.connectionId === "number"
        ? { connectionId: p.connectionId }
        : {}),
    },
    { enabled: isTransition, staleTime: 30_000, retry: 1 }
  );
  const move = isTransition ? moveEnds(p, statusRead.data) : null;
  // A timer's card: what runs now (never what ran when it was asked) and its epoch, sent back with the choice.
  const timersNow = trpc.timers.list.useQuery(undefined, {
    enabled: isTimer,
  }).data;
  const blocked =
    trpc.settings.get.useQuery(undefined, {
      enabled: isTimerStart,
      staleTime: 60_000,
    }).data?.overlapPolicy === "block";
  const key = str(p.issueKey);
  const running = (timersNow ?? []).filter(
    x => x.state === "running" && x.issueKey !== key
  );
  const seenEpoch = Math.max(0, ...(timersNow ?? []).map(x => x.epoch));
  const askedAt = new Date(d.createdAt);
  // From when it starts: as proposed when that is earlier today, else now (empty). With timers running, as
  // far as a Switch may go back among them, read again as they change until the user types a time.
  const proposed = timerStartProposed(str(p.from));
  const [typedClock, setTimerClock] = useState<string | null>(null);
  const switching = isTimerStart && running.length > 0;
  const switchFrom = switching
    ? switchStart(timersNow ?? [], key, proposed, typedClock)
    : null;
  const timerClock =
    switchFrom?.clock ??
    typedClock ??
    (isTimerStart && proposed
      ? hhmm(proposed)
      : isTimerStop
        ? hhmm(askedAt)
        : "");
  const timerAt = switchFrom
    ? switchFrom.at
    : isTimer
      ? clockToday(timerClock, isTimerStop ? askedAt : new Date())
      : null;
  // A comment to write: the request itself, or the one after a move (advance_issue); a new issue's description; a worklog's comment.
  const asked = isComment
    ? str(p.text)
    : isCreate
      ? str(p.description)
      : str(p.comment);
  const hasText =
    !isTimer &&
    !isTie &&
    !isVersion &&
    !isAttachment &&
    !isUnknown &&
    !isWorklogDelete &&
    (isComment || isCreate || isWorklog || asked !== "");
  const [text, setText] = useState(asked);
  const summary = str(p.summary);
  const [title, setTitle] = useState(summary);
  // Time to log: its start (the clock on its day) and its length, as typed.
  const askedStart = new Date(str(p.started));
  const askedSeconds = typeof p.seconds === "number" ? p.seconds : 0;
  const askedClock = isWorklog ? hhmm(askedStart) : "";
  const askedDuration = isWorklog
    ? formatSeconds(askedSeconds, { days: false })
    : "";
  const [startClock, setStartClock] = useState(askedClock);
  const [durationText, setDurationText] = useState(askedDuration);
  const typed = isWorklog
    ? worklogTime(askedStart, startClock, durationText)
    : null;
  // A field left alone stays exactly as asked (a logged time may have seconds the clock doesn't show).
  const time = typed && {
    start: startClock === askedClock ? askedStart : typed.start,
    seconds: durationText === askedDuration ? askedSeconds : typed.seconds,
  };
  const timeChanged =
    !!time &&
    (time.start.getTime() !== askedStart.getTime() ||
      time.seconds !== askedSeconds);
  const approveTimer = (mode?: "switch" | "alongside") =>
    approve.mutate({
      id: d.id,
      revision: d.revision,
      ...(isTimerStart
        ? {
            timer: {
              // Parallel starts now: the time before is the running timers' already.
              from:
                timerAt && (!switching || mode === "switch")
                  ? timerAt.toISOString()
                  : null,
              seenEpoch,
              ...(mode ? { mode } : {}),
            },
          }
        : {}),
      ...(isTimerStop &&
      timerAt &&
      Math.abs(timerAt.getTime() - askedAt.getTime()) >= 60_000
        ? { stop: { end: timerAt.toISOString() } }
        : {}),
    });
  return {
    isComment,
    isCreate,
    isWorklog,
    isWorklogEdit,
    isWorklogDelete,
    isTimerStart,
    isTimerStop,
    isVersion,
    isAttachment,
    isUnknown,
    versionName,
    setVersionName,
    /** What the name typed is in the issue's project now: on the issue already, a version there (released or not), archived, new, unread (couldn't be read); null while read */
    versionState,
    /** A timer's card: the clock typed (start, or where a stop ends; empty: now), read as a moment (null: now or not a time) */
    timerClock,
    setTimerClock,
    timerAt,
    /** The clock typed isn't a time of the day, or not one a Switch may start from (empty is: now) */
    timerBadClock: timerClock.trim() !== "" && !timerAt,
    /** With timers running: why a Switch can't start at the clock typed, or (left empty) at the time proposed */
    switchProblem: switchFrom?.problem ?? null,
    /** The start the agent proposed, when it is earlier today */
    proposed,
    /** The timers running on other issues now: Switch or Parallel is chosen among them */
    running,
    /** The issue's own timer now, if any (a stop shows how long it ran) */
    own: (timersNow ?? []).find(x => x.issueKey === key) ?? null,
    /** Parallel refused by the user's overlap policy */
    parallelBlocked: blocked,
    timersReady: !isTimer || !!timersNow,
    askedAt,
    approveTimer,
    isTransition,
    /** A move's ends (null: not a move). */
    move,
    isTie,
    hasText,
    startClock,
    setStartClock,
    durationText,
    setDurationText,
    /** The time as on the card, null while it can't be logged (a duration not read, out of 1 min–24 h) */
    time,
    text,
    setText,
    title,
    setTitle,
    busy: d.state === "resolving" || approve.isPending || reject.isPending,
    failed: approve.error?.message ?? reject.error?.message,
    approve: () =>
      approve.mutate({
        id: d.id,
        revision: d.revision,
        // Time to log: the start, the length and the comment (may be emptied) as left on the card, when changed.
        ...(isWorklog && time && (timeChanged || text.trim() !== asked.trim())
          ? {
              worklog: {
                started: time.start.toISOString(),
                seconds: time.seconds,
                comment: text,
              },
            }
          : {}),
        // A new issue's description may be emptied; a comment's text may not.
        ...(isWorklog
          ? {}
          : isCreate
            ? text.trim() !== asked.trim()
              ? { description: text }
              : {}
            : hasText && text.trim() && text.trim() !== asked.trim()
              ? { text }
              : {}),
        ...(isCreate && title.trim() !== summary.trim() ? { title } : {}),
        ...(isVersion &&
        versionName.trim() &&
        versionName.trim() !== str(p.name).trim()
          ? { version: { name: versionName.trim() } }
          : {}),
      }),
    reject: () => reject.mutate({ id: d.id, revision: d.revision }),
  };
}

/** A write of the user's logged time: logged, changed or deleted. */
export const isWorklogWrite = (write: unknown): boolean =>
  ["worklog", "worklog-edit", "worklog-delete"].includes(str(write));

/** A worklog's day, start, end and length in words, from its start (ISO) and seconds as a request holds them. */
export function worklogSpan(
  started: unknown,
  seconds: unknown
): { day: string; start: string; end: string; duration: string } {
  const at = new Date(str(started));
  const length = typeof seconds === "number" ? seconds : 0;
  const ok = !Number.isNaN(at.getTime());
  return {
    day: ok ? formatDate(at, "long") : "",
    start: ok ? hhmm(at) : "",
    end: ok ? hhmm(new Date(at.getTime() + length * 1000)) : "",
    duration: formatDuration(length),
  };
}

export type AgentWriteAnswer = ReturnType<typeof useAgentWriteAnswer>;

type VersionsNow = {
  onIssue: { name: string }[];
  project: { name: string; released: boolean }[];
  archived: string[];
};
/** What a version's name is in the issue's project now (any case, trimmed); null while it is read. */
export function versionStateOf(
  v: VersionsNow | undefined,
  name: string
): "set" | "released" | "exists" | "archived" | "new" | null {
  if (!v) return null;
  const same = (n: string) =>
    n.trim().toLowerCase() === name.trim().toLowerCase();
  if (v.onIssue.some(x => same(x.name))) return "set";
  const there = v.project.find(x => same(x.name));
  if (there) return there.released ? "released" : "exists";
  return v.archived.some(same) ? "archived" : "new";
}

/** A start proposed for the card: an instant earlier today, else none (the card starts now). */
export function timerStartProposed(
  from: string,
  now = new Date()
): Date | null {
  if (!from) return null;
  const at = new Date(from);
  if (
    Number.isNaN(at.getTime()) ||
    at.getTime() > now.getTime() ||
    at.toDateString() !== now.toDateString()
  )
    return null;
  return at;
}

type TimerNow = {
  issueKey: string;
  state: string;
  runningSince: Date | null;
  trackedFrom: Date;
  pausedAt: Date | null;
  /** With holes cut in it: where its time is, on whole minutes */
  pieces?: readonly { start: Date; seconds: number }[] | null;
};

/** What a running timer has to log up to `at`, its holes left out. */
const toLogAt = (x: TimerNow, at: Date): number =>
  x.pieces
    ? x.pieces.reduce((sum, p) => {
        const until = Math.min(at.getTime(), p.start.getTime() + p.seconds * 1000);
        return sum + Math.max(0, until - p.start.getTime()) / 1000;
      }, 0)
    : Math.floor((at.getTime() - x.trackedFrom.getTime()) / 1000);
/** Why a Switch can't start at a moment: before a timer last started or stopped, a timer left with no time, or not yet come. */
export type SwitchProblem =
  | { why: "before"; since: Date }
  | { why: "empties"; key: string }
  | { why: "future" };

/** What keeps a Switch to `key` from starting at `at`, as the server checks it (api/routers/timers.ts startTimerIn); null when nothing does. */
function switchProblemAt(
  timers: readonly TimerNow[],
  key: string,
  at: Date,
  now: Date
): SwitchProblem | null {
  const others = timers.flatMap(x =>
    x.runningSince && x.issueKey !== key
      ? [{ ...x, runningSince: x.runningSince }]
      : []
  );
  const since = Math.max(
    switchEarliest(others),
    ...timers.flatMap(x => (x.pausedAt ? [x.pausedAt.getTime()] : []))
  );
  if (at.getTime() < since) return { why: "before", since: new Date(since) };
  if (at.getTime() > now.getTime()) return { why: "future" };
  const emptied = others.find(x =>
    leftWithNothing(toLogAt(x, now), at, toLogAt(x, at))
  );
  return emptied ? { why: "empties", key: emptied.issueKey } : null;
}

/**
 * Where a Switch starts, with timers running: the clock as typed, else the start proposed when it can be
 * (exactly that moment), else empty, from now, with what was wrong with it. `at`: null for now, or when
 * the clock typed can't be (`problem`). A clock in the minute a timer started is that start: it shows no seconds.
 */
export function switchStart(
  timers: readonly TimerNow[],
  key: string,
  proposed: Date | null,
  typed: string | null,
  now = new Date()
): { clock: string; at: Date | null; problem: SwitchProblem | null } {
  if (!typed) {
    const problem = proposed && switchProblemAt(timers, key, proposed, now);
    return typed === null && proposed && !problem
      ? { clock: hhmm(proposed), at: proposed, problem: null }
      : { clock: "", at: null, problem };
  }
  const clock = clockToday(typed, now);
  if (!clock) return { clock: typed, at: null, problem: null };
  const problem = switchProblemAt(timers, key, clock, now);
  if (problem?.why === "before" && hhmm(problem.since) === typed) {
    const since = problem.since;
    const still = switchProblemAt(timers, key, since, now);
    return { clock: typed, at: still ? null : since, problem: still };
  }
  return { clock: typed, at: problem ? null : clock, problem };
}

/** A clock typed on a card (14:20), on the given day; null when empty or not a time. */
export function clockToday(clock: string, day: Date): Date | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Number(m[1]),
    Number(m[2])
  );
}

/** Time to log as on the card: the asked day at the clock typed, for the duration typed; null when it can't be logged. */
export function worklogTime(
  day: Date,
  clock: string,
  duration: string
): { start: Date; seconds: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  const seconds = parseDurationToSeconds(duration);
  if (
    !m ||
    Number(m[1]) > 23 ||
    Number(m[2]) > 59 ||
    seconds === null ||
    Number.isNaN(day.getTime())
  )
    return null;
  if (seconds < 60 || seconds > MAX_WORKLOG_SECONDS) return null;
  const start = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Number(m[1]),
    Number(m[2])
  );
  return { start, seconds: Math.round(seconds / 60) * 60 };
}

/** A new issue's classification as asked (labels, components, priority, parent), one line each. */
export function createClassification(p: Record<string, unknown>): string[] {
  const nameOf = (x: unknown): string =>
    typeof x === "string"
      ? x
      : x && typeof x === "object" && "name" in x
        ? str(x.name)
        : "";
  const names = (v: unknown) =>
    Array.isArray(v) ? (v as unknown[]).map(nameOf).filter(Boolean) : [];
  const labels = names(p.labels);
  const components = names(p.components);
  const priority =
    p.priority && typeof p.priority === "object" && "name" in p.priority
      ? str(p.priority.name)
      : "";
  return [
    ...(labels.length
      ? [t("ui.agentWrite.createLabels", { labels: labels.join(", ") })]
      : []),
    ...(components.length
      ? [
          t("ui.agentWrite.createComponents", {
            components: components.join(", "),
          }),
        ]
      : []),
    ...(priority ? [t("ui.agentWrite.createPriority", { priority })] : []),
    ...(str(p.parent)
      ? [t("ui.agentWrite.createParent", { parent: str(p.parent) })]
      : []),
  ];
}

/** A field's value as the card shows it: a name or value of an option, lists joined, anything else as JSON. */
function fieldValueText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return (v as unknown[]).map(fieldValueText).join(", ");
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["name", "value", "displayName", "key", "id"]) if (typeof o[k] === "string" || typeof o[k] === "number") return String(o[k]);
  }
  return JSON.stringify(v) ?? "";
}

/**
 * Every field a move or a new issue writes, one line each (its name as asked, else its id, and
 * the value): the card shows all that approving writes, nothing kept out of sight.
 */
export function fieldLines(p: Record<string, unknown>): string[] {
  const fields = p.fields && typeof p.fields === "object" && !Array.isArray(p.fields) ? (p.fields as Record<string, unknown>) : {};
  const names = p.fieldNames && typeof p.fieldNames === "object" ? (p.fieldNames as Record<string, unknown>) : {};
  return Object.entries(fields).map(([id, v]) => t("ui.agentWrite.fieldValue", { name: str(names[id], id), value: fieldValueText(v) }));
}

/** The kinds of write that tie issues or change who watches one (api/agent/issueTies.ts). */
const TIE_WRITES = ["link", "unlink", "parent", "watcher"];
export const isTieWrite = (write: unknown): boolean =>
  TIE_WRITES.includes(str(write));

/** A watcher as the card names them: their name, and their login where the tracker has one. */
const personOf = (v: unknown): string => {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const name = str(o.name);
  const handle = str(o.handle);
  return handle && handle !== name ? `${name} (${handle})` : name;
};

/** The question's title: "Comment on KEY?", "Move KEY?", a new issue in a project, time to log, a tie or a watcher. */
export function agentWriteTitle(d: AgentWriteView): string {
  const p = d.payload;
  const key = str(p.issueKey);
  switch (p.write) {
    case "create":
      return t("ui.agentWrite.createTitle", { project: str(p.project) });
    case "worklog":
      return t("ui.agentWrite.worklogTitle", { key });
    case "worklog-edit":
      return t("ui.agentWrite.worklogEditTitle", { key });
    case "worklog-delete":
      return t("ui.agentWrite.worklogDeleteTitle", { key });
    case "timer-start":
      return t("ui.agentWrite.timerStartTitle", { key });
    case "timer-stop":
      return t("ui.agentWrite.timerStopTitle", { key });
    case "comment":
      return t("ui.agentWrite.commentTitle", { key });
    case "link":
      return t("ui.agentWrite.linkTitle", { key, other: str(p.otherKey) });
    case "unlink":
      return t("ui.agentWrite.unlinkTitle", { key, other: str(p.otherKey) });
    case "parent":
      return str(p.parent)
        ? t("ui.agentWrite.parentTitle", { key, parent: str(p.parent) })
        : t("ui.agentWrite.parentClearTitle", { key });
    case "watcher":
      return p.action === "remove"
        ? t("ui.agentWrite.watcherRemoveTitle", {
            key,
            person: personOf(p.person),
          })
        : t("ui.agentWrite.watcherAddTitle", {
            key,
            person: personOf(p.person),
          });
    case "version":
      return t("ui.agentWrite.versionTitle", { key });
    case "attachment":
      return t("ui.agentWrite.attachmentTitle", { key });
    case "transition":
      return t("ui.agentWrite.moveTitle", { key });
    default:
      return t("ui.agentWrite.unknownTitle", { key });
  }
}

type StatusEnd = { status: string; category: string };

/** A move's two ends: from where the issue is now (read on its tracker), else from where it was when asked (null: a request that didn't say). */
export function moveEnds(
  p: Record<string, unknown>,
  now: StatusEnd | undefined
): { from: StatusEnd | null; to: StatusEnd } {
  const asked = str(p.fromStatus);
  return {
    from:
      now ??
      (asked ? { status: asked, category: str(p.fromCategory) } : null),
    to: { status: str(p.toStatus), category: str(p.toCategory) },
  };
}

/** What a tie or a watcher does, one line each, as the tracker words it ("PRJ-1 blocks PRJ-2"), with the other issue's title. */
export function tieLines(
  p: Record<string, unknown>
): { text: string; muted?: boolean }[] {
  const key = str(p.issueKey);
  const titled = (title: unknown) =>
    str(title) ? [{ text: str(title), muted: true }] : [];
  switch (p.write) {
    case "link":
      return [
        {
          text: t("ui.agentWrite.linkWhat", {
            key,
            label: str(p.label),
            other: str(p.otherKey),
          }),
        },
        ...titled(p.otherTitle),
        {
          text: t("ui.agentWrite.linkType", { type: str(p.typeName) }),
          muted: true,
        },
      ];
    case "unlink":
      return [
        {
          text: t("ui.agentWrite.unlinkWhat", {
            key,
            label: str(p.label),
            other: str(p.otherKey),
          }),
        },
        ...titled(p.otherTitle),
      ];
    case "parent":
      return str(p.parent)
        ? [
            {
              text: t("ui.agentWrite.parentWhat", {
                key,
                parent: str(p.parent),
              }),
            },
            ...titled(p.parentTitle),
            {
              text: str(p.from)
                ? t("ui.agentWrite.parentFrom", { from: str(p.from) })
                : t("ui.agentWrite.parentNone"),
              muted: true,
            },
          ]
        : [
            {
              text: t("ui.agentWrite.parentClearWhat", {
                key,
                from: str(p.from) || "—",
              }),
            },
          ];
    case "watcher":
      return [
        {
          text:
            p.action === "remove"
              ? t("ui.agentWrite.watcherRemoveWhat", {
                  person: personOf(p.person),
                  key,
                })
              : t("ui.agentWrite.watcherAddWhat", {
                  person: personOf(p.person),
                  key,
                }),
        },
      ];
    default:
      return [];
  }
}

/** The approve button's words for a tie or a watcher. */
export function tieApproveLabel(p: Record<string, unknown>): string {
  switch (p.write) {
    case "link":
      return t("ui.agentWrite.linkIt");
    case "unlink":
      return t("ui.agentWrite.unlinkIt");
    case "parent":
      return str(p.parent)
        ? t("ui.agentWrite.parentIt")
        : t("ui.agentWrite.parentClearIt");
    default:
      return p.action === "remove"
        ? t("ui.agentWrite.watcherRemoveIt")
        : t("ui.agentWrite.watcherAddIt");
  }
}
