import { AI_REFUSALS } from "@contracts/ai";
import type { ChatMemberView, ChatMessageView, ChatThreadView } from "@contracts/chat";
import { problemKey } from "@/components/issue/aiPlanningText";
import { useAiAllowed } from "@/hooks/useAi";
import { t, type MessageKey } from "@/i18n";
import { nameIn } from "./chatText";

// The AI in an issue chat in words (docs/work/ai-layer.md §8b): who may bring it in, why a member
// can't host it, what its events say. Pure but for the hook; shared by the chat's components.

/** Whether the signed-in person may bring the AI into a chat and ask it (synchronous, from auth.me). */
export const useChatAiAllowed = (): boolean => useAiAllowed("chatAgent");

const HOST_PROBLEMS = ["notMember", "noIssue", "ownKey", ...AI_REFUSALS] as const;
type HostProblem = (typeof HOST_PROBLEMS)[number];
const isHostProblem = (p: string): p is HostProblem => (HOST_PROBLEMS as readonly string[]).includes(p);

/** Why a member can't host the AI now, in words about them. */
export const hostProblemText = (problem: string | null): string => t(`pages.chat.ai.problem.${problem !== null && isHostProblem(problem) ? problem : "unknown"}`);

/** Why a turn ended without an answer: the run's error, a refusal about its host, or general words. */
export function failedText(problem: string): string {
  if ((AI_REFUSALS as readonly string[]).includes(problem)) return hostProblemText(problem);
  const key: MessageKey = problemKey({ status: problem === "cancelled" ? "cancelled" : "failed", errorCode: problem === "cancelled" ? null : problem });
  return t(key);
}

/** Whose code and settings the AI works with, in words ("your …" for the reader, "their own …" for whoever chose themselves). */
export function hostPhrase(members: readonly ChatMemberView[], host: number, self: number | null, by: number | null = null): string {
  if (host === self) return t("pages.chat.ai.hostPhraseYou");
  if (host === by) return t("pages.chat.ai.hostPhraseOwn");
  return t("pages.chat.ai.hostPhrase", { name: nameIn(members, host, self) });
}

/** What one of the AI's events says happened (null: not an AI event). */
export function aiSystemText(m: Pick<ChatMessageView, "ai" | "authorId">, members: readonly ChatMemberView[], self: number | null): string | null {
  const ai = m.ai;
  if (!ai) return null;
  const who = nameIn(members, m.authorId, self);
  switch (ai.kind) {
    case "joined":
      return ai.host === null ? t("pages.chat.ai.system.joined", { name: who }) : t("pages.chat.ai.system.joinedHost", { name: who, host: hostPhrase(members, ai.host, self, m.authorId) });
    case "host":
      return t("pages.chat.ai.system.host", { name: who, host: hostPhrase(members, ai.host, self, m.authorId) });
    case "left":
      return ai.why === "hostLeft" ? t("pages.chat.ai.system.hostLeft", { name: m.authorId !== null && m.authorId === self ? t("pages.chat.ai.you") : who }) : t("pages.chat.ai.system.removed", { name: who });
    case "failed":
      return t("pages.chat.ai.system.failed", { problem: failedText(ai.problem) });
    default:
      return t("pages.chat.ai.wrote");
  }
}


/** Whether the reader may bring the AI into this chat now (their AI settings have it, and it isn't here). */
export const mayBringAi = (allowed: boolean, thread: Pick<ChatThreadView, "ai">): boolean => allowed && thread.ai === null;

/** Whether the reader may ask the AI about this message: their own words, the AI here with a host, their AI settings having it. */
export const mayAskAi = (allowed: boolean, m: Pick<ChatMessageView, "kind" | "body" | "ai" | "authorId" | "deleted">, self: number | null, thread: Pick<ChatThreadView, "ai">): boolean =>
  allowed && !m.deleted && m.ai === null && m.kind === "text" && m.authorId !== null && m.authorId === self && m.body.trim() !== "" && thread.ai !== null && thread.ai.hostId !== null;

/** What the AI is doing now, in words ("" when nothing): answering, or waiting for its host's desktop. */
export function aiTurnText(thread: Pick<ChatThreadView, "ai" | "members">, self: number | null): string {
  const ai = thread.ai;
  if (!ai?.busy) return "";
  if (!ai.waiting) return t("pages.chat.ai.busy");
  return ai.hostId === self || ai.hostId === null ? t("pages.chat.ai.waitingDesktopYou") : t("pages.chat.ai.waitingDesktop", { name: nameIn(thread.members, ai.hostId, self) });
}
