import { AI_REFUSALS } from "@contracts/ai";
import type { ChatMemberView, ChatMessageView } from "@contracts/chat";
import { problemKey } from "@/components/issue/aiPlanningText";
import { t } from "@/i18n";
import { nameIn } from "./chatText";

// The lines the AI wrote in an issue chat, in words: what its events say and why a turn failed.
// Older chats only: nothing writes these lines any more.

/** Why a turn ended without an answer: a refusal about its host, the run's error, or general words. */
export function failedText(problem: string): string {
  const refusal = AI_REFUSALS.find(r => r === problem);
  if (refusal) return t(`pages.chat.ai.problem.${refusal}`);
  return t(problemKey(problem === "cancelled" ? { status: "cancelled", errorCode: null } : { status: "failed", errorCode: problem }));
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
