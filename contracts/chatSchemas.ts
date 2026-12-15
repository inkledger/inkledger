// The API's checks of what a chat message carries (contracts/chat.ts): kept apart, so the page's
// first load never carries zod for them.
import { z } from "zod";
import { CHAT_REFS_MAX, type ChatRef } from "./chat";
import { t } from "./i18n";
import { QUESTION_STATES, WORK_LINE_MAX, WORK_QUESTION_ID_RE, WORK_QUESTIONS_MAX } from "./work";

/** An issue in a message: a snapshot of what its sender saw (the reader may not have it imported). */
export const chatIssueRef = z.object({
  kind: z.literal("issue"),
  key: z.string().min(1).max(100),
  title: z.string().max(500),
  status: z.string().max(200),
  category: z.string().max(40),
});
/** A worklog its author chose to show: date, time and words, nothing else of theirs. */
export const chatWorklogRef = z.object({
  kind: z.literal("worklog"),
  key: z.string().min(1).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  seconds: z.number().int().min(0).max(7 * 24 * 3600),
  comment: z.string().max(2000),
});
/** A tracker comment quoted into the chat ("Discuss in chat"). */
export const chatCommentRef = z.object({
  kind: z.literal("comment"),
  key: z.string().min(1).max(100),
  commentId: z.string().min(1).max(200),
  author: z.string().max(200),
  created: z.string().max(40),
  excerpt: z.string().max(2000),
});
/** A plan's questions forwarded to the chat (written by the server only: api/chat/workForward.ts). */
export const chatWorkRef = z.object({
  kind: z.literal("work"),
  id: z.string().min(1).max(64),
  number: z.number().int().min(0),
  issueKey: z.string().min(1).max(100),
  topic: z.string().max(WORK_LINE_MAX),
  questions: z
    .array(z.object({ id: z.string().regex(WORK_QUESTION_ID_RE), text: z.string().max(WORK_LINE_MAX), state: z.enum(QUESTION_STATES) }))
    .min(1)
    .max(WORK_QUESTIONS_MAX),
  answerTo: z.string().regex(WORK_QUESTION_ID_RE).optional(),
});
export const chatRef = z.discriminatedUnion("kind", [chatIssueRef, chatWorklogRef, chatCommentRef, chatWorkRef]);
export const chatRefs = z.array(chatRef).max(CHAT_REFS_MAX);
/**
 * The cards a member's own message may carry: never a work card, which only the server builds from
 * the plan (a card made up by hand would let anyone answer a question of a plan they can't see).
 */
export const chatSendRefs = chatRefs.refine((refs) => refs.every((r) => r.kind !== "work"), { error: () => t("server.chat.work.notByHand") });

// The schema and the type say the same thing (a change to one that the other misses fails to compile).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const refsAgree: Same<z.infer<typeof chatRef>, ChatRef> = true;

