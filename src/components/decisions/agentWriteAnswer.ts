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
    },
  });
  const reject = trpc.decisions.rejectAgentWrite.useMutation({ onSettled: done });
  const p = d.payload;
  const isComment = p.write === "comment";
  // A comment to write: the request itself, or the one after a move (advance_issue).
  const asked = isComment ? str(p.text) : str(p.comment);
  const hasText = isComment || asked !== "";
  const [text, setText] = useState(asked);
  return {
    isComment,
    hasText,
    text,
    setText,
    busy: d.state === "resolving" || approve.isPending || reject.isPending,
    failed: approve.error?.message ?? reject.error?.message,
    approve: () => approve.mutate({ id: d.id, revision: d.revision, ...(hasText && text.trim() !== asked.trim() ? { text } : {}) }),
    reject: () => reject.mutate({ id: d.id, revision: d.revision }),
  };
}

export type AgentWriteAnswer = ReturnType<typeof useAgentWriteAnswer>;

/** The question's title: "Comment on KEY?" or "Move KEY?". */
export function agentWriteTitle(d: AgentWriteView): string {
  const key = str(d.payload.issueKey);
  return d.payload.write === "comment" ? t("ui.agentWrite.commentTitle", { key }) : t("ui.agentWrite.moveTitle", { key });
}
