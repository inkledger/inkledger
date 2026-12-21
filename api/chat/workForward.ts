// A plan's open questions in an existing chat (docs/work/issue-work.md, plan section D):
// someone who sees the plan forwards some or all of its open questions into a chat they are in, as
// a "work" card; a member of that chat answers one by replying to the card, and the reply is the
// question's answer (the rules of api/work/questions.ts answerIn). Members answer even when they
// can't see the plan: the card is all they get of it (topic and questions as forwarded, each
// question's state now); the plan itself keeps its own visibility (api/work/access.ts, 404). Nothing
// is sent on its own: a card only enters a chat when someone forwards it.
//
// Where an answer came from is not kept on the question (its JSON has no such field): the chat
// keeps it, as the reply message carrying a work card with `answerTo` (chatAnswerLinks reads it back).
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { chatMessages, chatThreads, issueWork, type IssueWork } from "@db/schema";
import type { ChatMessageView, ChatRef, ChatWorkCardView } from "@contracts/chat";
import { questionState, type QuestionState } from "@contracts/work";
import { t } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { visibleTo } from "../work/access";
import { answerIn } from "../work/questions";
import { visibleRow } from "../work/store";
import { authorNames, questionsOf, resolvedPlans } from "../work/view";
import { memberOf, message, send } from "./store";

type WorkCard = Extract<ChatRef, { kind: "work" }>;

const workGone = () => new TRPCError({ code: "NOT_FOUND", message: t("server.work.notFound") });
const questionGone = () => new TRPCError({ code: "NOT_FOUND", message: t("server.work.questionNotFound") });
const notInCard = () => new TRPCError({ code: "NOT_FOUND", message: t("server.chat.work.notInCard") });

/** A plan's work cards in a message (its answers left out). */
const askingCards = (m: Pick<ChatMessageView, "refs" | "deleted">): WorkCard[] =>
  m.deleted ? [] : m.refs.filter((r): r is WorkCard => r.kind === "work" && r.answerTo === undefined);

export type ForwardInput = { threadId: number; planId: string; questionIds?: string[]; note: string; clientNonce: string; origin?: string };

/**
 * The plan's open questions (those asked for, else every open one) into the chat as a card, with the
 * forwarder's note as the message's words. The forwarder must be in the chat and see the plan (else
 * NOT_FOUND); a question asked for that isn't open is refused, as is a plan with none open. Sent twice
 * with the same nonce, it is written once.
 */
export async function forwardWork(userId: number, input: ForwardInput): Promise<{ message: ChatMessageView; row: IssueWork; count: number }> {
  await memberOf(userId, input.threadId);
  const row = await visibleRow(getDb(), userId, input.planId);
  if (row.kind !== "plan") throw workGone();
  const resolved = (await resolvedPlans([row.id])).has(row.id);
  const open = questionsOf(row).filter((q) => questionState(q, resolved) === "open");
  const asked = input.questionIds === undefined ? null : new Set(input.questionIds);
  const chosen = asked === null ? open : open.filter((q) => asked.has(q.id));
  if (asked !== null && chosen.length !== asked.size) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.chat.work.notOpen") });
  if (chosen.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.chat.work.noneOpen") });
  const card: WorkCard = {
    kind: "work",
    id: row.id,
    number: row.number,
    issueKey: row.issueKey,
    topic: row.topic,
    questions: chosen.map((q) => ({ id: q.id, text: q.text, state: "open" as const })),
  };
  const sent = await send(userId, { threadId: input.threadId, body: input.note, refs: [card], fileIds: [], clientNonce: input.clientNonce, origin: input.origin });
  return { message: sent, row, count: chosen.length };
}

export type AnswerInput = { messageId: number; planId: string; questionId: string; answer: string; clientNonce: string; origin?: string };

/**
 * A member's answer to one question of a work card in their chat: the question answered by them
 * (whether or not they see the plan; one answered already is refused, CONFLICT, but the same answer
 * again by the same person is no change), then their reply to the
 * card, carrying the answered question. NOT_FOUND when they aren't in the chat, the card doesn't
 * hold that question, or the plan or question is gone.
 */
export async function answerWork(userId: number, input: AnswerInput, now = new Date()): Promise<{ reply: ChatMessageView; row: IssueWork; outcome: "updated" | "unchanged" }> {
  const text = input.answer.trim();
  if (!text) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.chat.work.emptyAnswer") });
  const card = await message(userId, input.messageId);
  const ref = askingCards(card).find((r) => r.id === input.planId && r.questions.some((q) => q.id === input.questionId));
  const asked = ref?.questions.find((q) => q.id === input.questionId);
  if (!ref || !asked) throw notInCard();
  const out = await getDb().transaction(async (tx) => {
    // The plan under its lock, read without the caller's visibility: being in the chat is enough to answer.
    const [row] = await tx.select().from(issueWork).where(eq(issueWork.id, ref.id)).for("update");
    if (!row) throw workGone();
    const [resolution] =
      row.kind === "plan"
        ? await tx
            .select({ id: issueWork.id })
            .from(issueWork)
            .where(and(eq(issueWork.kind, "resolution"), eq(issueWork.planId, row.id)))
            .limit(1)
        : [];
    const kept = questionsOf(row);
    const current = kept.find((q) => q.id === input.questionId);
    // An answer given meanwhile (in Notes › Work, or by another member) is never replaced from the
    // chat; only the same answer again by the same person (a retry) passes, as no change.
    if (current && current.answeredAt !== null && !(current.answeredBy === userId && current.answer === text)) throw new TRPCError({ code: "CONFLICT", message: t("server.chat.work.alreadyAnswered") });
    const answered = answerIn(kept, input.questionId, text, userId, now, resolution !== undefined);
    if (!answered) throw questionGone();
    if (!answered.changed) return { row, outcome: "unchanged" as const };
    const [saved] = await tx.update(issueWork).set({ questions: JSON.stringify(answered.questions), updatedAt: now }).where(eq(issueWork.id, row.id)).returning();
    return { row: saved, outcome: "updated" as const };
  });
  const answerCard: WorkCard = { ...ref, questions: [{ id: asked.id, text: asked.text, state: "answered" }], answerTo: asked.id };
  const reply = await send(userId, { threadId: card.threadId, body: text, refs: [answerCard], fileIds: [], replyToId: card.id, clientNonce: input.clientNonce, origin: input.origin });
  return { reply, row: out.row, outcome: out.outcome };
}

/**
 * A message's work cards as a member reads them now: each forwarded question's state today and who
 * answered it, never the plan's text or an answer's words; `canOpen` when the reader sees the plan.
 */
export async function workCards(userId: number, messageId: number): Promise<ChatWorkCardView[]> {
  const cards = askingCards(await message(userId, messageId));
  if (cards.length === 0) return [];
  const ids = [...new Set(cards.map((c) => c.id))];
  const db = getDb();
  const [rows, seen, resolved] = await Promise.all([
    db.select().from(issueWork).where(inArray(issueWork.id, ids)),
    db
      .select({ id: issueWork.id })
      .from(issueWork)
      .where(and(inArray(issueWork.id, ids), visibleTo(userId))),
    resolvedPlans(ids),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visible = new Set(seen.map((r) => r.id));
  const names = await authorNames(rows.flatMap((r) => questionsOf(r).map((q) => q.answeredBy)));
  return cards.map((c) => {
    const row = byId.get(c.id);
    const kept = new Map((row ? questionsOf(row) : []).map((q) => [q.id, q]));
    const hasResolution = row !== undefined && row.kind === "plan" && resolved.has(row.id);
    return {
      planId: c.id,
      canOpen: visible.has(c.id),
      questions: c.questions.map((fwd) => {
        const q = kept.get(fwd.id);
        if (!q) return { id: fwd.id, state: "gone" as const, answeredByName: null, answeredAt: null };
        const state: QuestionState = questionState(q, hasResolution);
        return { id: fwd.id, state, answeredByName: q.answeredBy === null ? null : (names.get(q.answeredBy) ?? null), answeredAt: q.answeredAt };
      }),
    };
  });
}

/** An answer given in a chat: the reply that carried it. */
export type ChatAnswerLink = { threadId: number; messageId: number; authorId: number | null; at: number };

/**
 * The answers given in chats to these plans' questions: plan id → question id → the latest reply
 * that answered it. Whether a question's current answer is that one: the same answerer, given at
 * (about) the same moment (answeredViaChat). For the answer lists (work.answers' `via`).
 */
export async function chatAnswerLinks(planIds: readonly string[], anchor: { trackerType: string; trackerBase: string; remoteId: string }): Promise<Map<string, Map<string, ChatAnswerLink>>> {
  const out = new Map<string, Map<string, ChatAnswerLink>>();
  const wanted = [...new Set(planIds)];
  if (wanted.length === 0) return out;
  // Only the chats about the plans' issue: a forwarded card lives in one of them.
  const threads = getDb()
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(and(eq(chatThreads.trackerType, anchor.trackerType), eq(chatThreads.trackerBase, anchor.trackerBase), eq(chatThreads.issueRemoteId, anchor.remoteId)));
  const holds = wanted.map((id) => sql`${chatMessages.refs}::jsonb @> ${JSON.stringify([{ kind: "work", id }])}::jsonb`);
  const rows = await getDb()
    .select({ id: chatMessages.id, threadId: chatMessages.threadId, authorId: chatMessages.authorId, refs: chatMessages.refs, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(and(inArray(chatMessages.threadId, threads), isNull(chatMessages.deletedAt), sql`${chatMessages.refs} LIKE '%"answerTo"%'`, or(...holds)))
    .orderBy(chatMessages.id);
  for (const r of rows) {
    let refs: unknown;
    try {
      refs = JSON.parse(r.refs);
    } catch {
      continue;
    }
    if (!Array.isArray(refs)) continue;
    for (const ref of refs as ChatRef[]) {
      if (ref.kind !== "work" || ref.answerTo === undefined || !wanted.includes(ref.id)) continue;
      const plan = out.get(ref.id) ?? new Map<string, ChatAnswerLink>();
      plan.set(ref.answerTo, { threadId: r.threadId, messageId: r.id, authorId: r.authorId, at: r.createdAt.getTime() });
      out.set(ref.id, plan);
    }
  }
  return out;
}

/** How far apart an answer and the reply that carried it may be written (they are one action). */
const SAME_ACTION_MS = 60_000;

/** The question's current answer is the one a chat reply gave. */
export const answeredViaChat = (q: { answeredBy: number | null; answeredAt: number | null }, link: ChatAnswerLink | undefined): boolean =>
  link !== undefined && q.answeredAt !== null && q.answeredBy !== null && q.answeredBy === link.authorId && Math.abs(link.at - q.answeredAt) <= SAME_ACTION_MS;
