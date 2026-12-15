import { useState } from "react";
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
    },
  });
  const reject = trpc.decisions.rejectAgentWrite.useMutation({ onSettled: done });
  const p = d.payload;
  const isComment = p.write === "comment";
  const isCreate = p.write === "create";
  // A comment to write: the request itself, or the one after a move (advance_issue); a new issue's description.
  const asked = isComment ? str(p.text) : isCreate ? str(p.description) : str(p.comment);
  const hasText = isComment || isCreate || asked !== "";
  const [text, setText] = useState(asked);
  const summary = str(p.summary);
  const [title, setTitle] = useState(summary);
  return {
    isComment,
    isCreate,
    hasText,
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
        // A new issue's description may be emptied; a comment's text may not.
        ...(isCreate ? (text.trim() !== asked.trim() ? { description: text } : {}) : hasText && text.trim() && text.trim() !== asked.trim() ? { text } : {}),
        ...(isCreate && title.trim() !== summary.trim() ? { title } : {}),
      }),
    reject: () => reject.mutate({ id: d.id, revision: d.revision }),
  };
}

export type AgentWriteAnswer = ReturnType<typeof useAgentWriteAnswer>;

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
  return d.payload.write === "comment" ? t("ui.agentWrite.commentTitle", { key }) : t("ui.agentWrite.moveTitle", { key });
}
