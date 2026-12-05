import type { ChatMemberView, ChatThreadView } from "@contracts/chat";
import { INTL_TAG } from "@contracts/i18n";
import { currentLocale, t } from "@/i18n";

/** The Chat tab with a thread open (Back returns where it was opened from). */
export const chatPath = (threadId: number) => `/notifications?tab=chat&thread=${threadId}&cdetail`;

/** A chat file's address (sent ones to the thread's members, a draft to its uploader). */
export const chatFileUrl = (id: number, download = false) => `/api/chat/files/${id}${download ? "?download=1" : ""}`;

/** Someone in a thread by id, as the thread names them ("You" for the reader). */
export function nameIn(members: readonly ChatMemberView[], id: number | null, self: number | null): string {
  if (id === null) return t("pages.chat.removedUser");
  if (id === self) return t("pages.chat.you");
  return members.find((m) => m.userId === id)?.name || t("pages.chat.removedUser");
}

/** The other people still in a thread (not the reader, not who left). */
export const othersIn = (members: readonly ChatMemberView[], self: number | null): ChatMemberView[] => members.filter((m) => m.userId !== self && !m.left);

/** A thread's latest line as a list shows it ("" for none or a system line). */
export function lastLine(thread: Pick<ChatThreadView, "members" | "last">, self: number | null): string {
  const last = thread.last;
  if (!last || last.kind === "system") return "";
  // The AI's words: named as the AI; their text only for a reader who uses AI (else that it wrote).
  if (last.ai) return `${t("pages.chat.ai.name")}: ${last.preview || t("pages.chat.ai.wrote")}`;
  // Who wrote it, unless it can only be the one person shown already (a 1:1).
  const who = last.authorId === self ? `${t("pages.chat.you")}: ` : othersIn(thread.members, self).length > 1 ? `${nameIn(thread.members, last.authorId, self)}: ` : "";
  return `${who}${last.preview || (last.files > 0 ? t("pages.chat.filesOnly", { count: last.files }) : "")}`;
}

/** "Ann, Bob and 2 more". */
export function namesList(names: string[], max = 3): string {
  if (names.length <= max) return new Intl.ListFormat(INTL_TAG[currentLocale()], { type: "conjunction" }).format(names);
  return t("pages.chat.and", { names: names.slice(0, max).join(", "), count: names.length - max });
}

/** The id of a chat's issue pane or layer (the header's toggle controls it). */
export const chatIssuePaneId = (threadId: number) => `chat-issue-${threadId}`;
