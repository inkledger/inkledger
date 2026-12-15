import { useState } from "react";
import { MAX_WORKLOG_SECONDS, formatDuration, formatSeconds, hhmm, parseDurationToSeconds } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../api/router";

/** A question of decisions.list; here one of kind "agent-write". */
export type AgentWriteView = inferRouterOutputs<AppRouter>["decisions"]["list"][number];

export const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

/**
 * Answering a coding agent's write (api/agent/writeRequests.ts): the text as asked (the comment, or
 * the one after a move), what the user typed over it, approve (the text sent only when changed) and
 * reject. A failed or uncertain write says so in a toast; a refusal (answered elsewhere: CONFLICT)
 * stays in `failed`. Its own hook so the place that draws it knows when it is busy (a dialog may not
 * close then).
 */
export function useAgentWriteAnswer(d: AgentWriteView) {
  const utils = trpc.useUtils();
  const done = () => void utils.decisions.list.invalidate();
  const approve = trpc.decisions.approveAgentWrite.useMutation({
    onSettled: done,
    onSuccess: s => {
      if (s.status === "failed") toast.error(t("ui.agentWrite.failed", { error: s.error ?? "" }));
      else if (s.status === "unknown") toast.warning(t("ui.agentWrite.unknown", { error: s.error ?? "" }));
      else if (typeof s.result?.commentError === "string") toast.warning(t("ui.agentWrite.commentFailed", { error: s.result.commentError }));
      else if (s.write === "create" && s.status === "done") toast.success(t("ui.agentWrite.created", { key: s.issueKey }));
      else if (s.write === "worklog" && s.status === "done" && typeof s.result?.seconds === "number") toast.success(t("ui.agentWrite.logged", { duration: formatDuration(s.result.seconds), key: s.issueKey }));
    },
  });
  const reject = trpc.decisions.rejectAgentWrite.useMutation({ onSettled: done });
  const p = d.payload;
  const isComment = p.write === "comment";
  const isCreate = p.write === "create";
  const isWorklog = p.write === "worklog";
  // A comment to write: the request itself, or the one after a move (advance_issue); a new issue's description; a worklog's comment.
  const asked = isComment ? str(p.text) : isCreate ? str(p.description) : str(p.comment);
  const hasText = isComment || isCreate || isWorklog || asked !== "";
  const [text, setText] = useState(asked);
  const summary = str(p.summary);
  const [title, setTitle] = useState(summary);
  // Time to log: its start (the clock on its day) and its length, as typed.
  const askedStart = new Date(str(p.started));
  const askedSeconds = typeof p.seconds === "number" ? p.seconds : 0;
  const [startClock, setStartClock] = useState(isWorklog ? hhmm(askedStart) : "");
  const [durationText, setDurationText] = useState(isWorklog ? formatSeconds(askedSeconds, { days: false }) : "");
  const time = isWorklog ? worklogTime(askedStart, startClock, durationText) : null;
  const timeChanged = !!time && (time.start.getTime() !== askedStart.getTime() || time.seconds !== askedSeconds);
  return {
    isComment,
    isCreate,
    isWorklog,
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
          ? { worklog: { started: time.start.toISOString(), seconds: time.seconds, comment: text } }
          : {}),
        // A new issue's description may be emptied; a comment's text may not.
        ...(isWorklog ? {} : isCreate ? (text.trim() !== asked.trim() ? { description: text } : {}) : hasText && text.trim() && text.trim() !== asked.trim() ? { text } : {}),
        ...(isCreate && title.trim() !== summary.trim() ? { title } : {}),
      }),
    reject: () => reject.mutate({ id: d.id, revision: d.revision }),
  };
}

export type AgentWriteAnswer = ReturnType<typeof useAgentWriteAnswer>;

/** Time to log as on the card: the asked day at the clock typed, for the duration typed; null when it can't be logged. */
export function worklogTime(day: Date, clock: string, duration: string): { start: Date; seconds: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  const seconds = parseDurationToSeconds(duration);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || seconds === null || Number.isNaN(day.getTime())) return null;
  if (seconds < 60 || seconds > MAX_WORKLOG_SECONDS) return null;
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(m[1]), Number(m[2]));
  return { start, seconds: Math.round(seconds / 60) * 60 };
}

/** A new issue's classification as asked (labels, components, priority, parent), one line each. */
export function createClassification(p: Record<string, unknown>): string[] {
  const nameOf = (x: unknown): string => (typeof x === "string" ? x : x && typeof x === "object" && "name" in x ? str(x.name) : "");
  const names = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(nameOf).filter(Boolean) : []);
  const labels = names(p.labels);
  const components = names(p.components);
  const priority = p.priority && typeof p.priority === "object" && "name" in p.priority ? str(p.priority.name) : "";
  return [
    ...(labels.length ? [t("ui.agentWrite.createLabels", { labels: labels.join(", ") })] : []),
    ...(components.length ? [t("ui.agentWrite.createComponents", { components: components.join(", ") })] : []),
    ...(priority ? [t("ui.agentWrite.createPriority", { priority })] : []),
    ...(str(p.parent) ? [t("ui.agentWrite.createParent", { parent: str(p.parent) })] : []),
  ];
}

/** The question's title: "Comment on KEY?", "Move KEY?" or a new issue in a project. */
export function agentWriteTitle(d: AgentWriteView): string {
  const key = str(d.payload.issueKey);
  if (d.payload.write === "create") return t("ui.agentWrite.createTitle", { project: str(d.payload.project) });
  if (d.payload.write === "worklog") return t("ui.agentWrite.worklogTitle", { key });
  return d.payload.write === "comment" ? t("ui.agentWrite.commentTitle", { key }) : t("ui.agentWrite.moveTitle", { key });
}
