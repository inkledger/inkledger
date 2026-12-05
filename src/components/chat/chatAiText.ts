import { AI_REFUSALS } from "@contracts/ai";
import type { ChatMemberView, ChatMessageView } from "@contracts/chat";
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

/** Whose code and settings the AI works with, in words ("your …" for the reader). */
export const hostPhrase = (members: readonly ChatMemberView[], host: number, self: number | null): string =>
  host === self ? t("pages.chat.ai.hostPhraseYou") : t("pages.chat.ai.hostPhrase", { name: nameIn(members, host, self) });

/** What one of the AI's events says happened (null: not an AI event). */
export function aiSystemText(m: Pick<ChatMessageView, "ai" | "authorId">, members: readonly ChatMemberView[], self: number | null): string | null {
  const ai = m.ai;
  if (!ai) return null;
  const who = nameIn(members, m.authorId, self);
  switch (ai.kind) {
    case "joined":
      return ai.host === null ? t("pages.chat.ai.system.joined", { name: who }) : t("pages.chat.ai.system.joinedHost", { name: who, host: hostPhrase(members, ai.host, self) });
    case "host":
      return t("pages.chat.ai.system.host", { name: who, host: hostPhrase(members, ai.host, self) });
    case "left":
      return ai.why === "hostLeft" ? t("pages.chat.ai.system.hostLeft", { name: m.authorId !== null && m.authorId === self ? t("pages.chat.ai.you") : who }) : t("pages.chat.ai.system.removed", { name: who });
    case "failed":
      return t("pages.chat.ai.system.failed", { problem: failedText(ai.problem) });
    default:
      return t("pages.chat.ai.wrote");
  }
}

