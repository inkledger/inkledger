import { z } from "zod";
import { CHAT_BODY_MAX, CHAT_FILES_PER_MESSAGE, CHAT_FILTERS, CHAT_KEEP_MAX, CHAT_MEMBERS_MAX, CHAT_REACTIONS, CHAT_SEARCH_MIN, CHAT_THREAD_STATES } from "@contracts/chat";
import { chatSendRefs } from "@contracts/chatSchemas";
import { WORK_LINE_MAX, WORK_QUESTION_ID_RE, WORK_QUESTIONS_MAX } from "@contracts/work";
import { createRouter, permProcedure, protectedProcedure } from "../middleware";
import { issueKeyInput } from "../lib/inputs";
import { record } from "../lib/audit";
import { publishEphemeral } from "../lib/userEvents";
import { CHAT_LIMITS, fits, throttle, typingKey } from "../chat/limits";
import {
  addMembers,
  candidates,
  edit,
  leave,
  listThreads,
  markRead,
  message,
  messages,
  openThread,
  publish,
  publishFiles,
  react,
  remove,
  search,
  send,
  setPrefs,
  setState,
  threadsForIssue,
  threadView,
  typingTargets,
  unreadCount,
} from "../chat/store";
import { ask as aiAsk, hostsOf, join as aiJoin, leaveAi, setHost as aiSetHost } from "../chat/ai";
import { answerWork, forwardWork, workCards } from "../chat/workForward";

const id = z.number().int().positive();
const onIssue = { connectionId: id, key: issueKeyInput };
const people = z.array(id).min(1).max(CHAT_MEMBERS_MAX - 1);
const nonce = z.string().min(8).max(64).regex(/^[\w-]+$/);
const questionId = z.string().regex(WORK_QUESTION_ID_RE);
const workTarget = (row: { id: string; authorId: number | null }) => ({ type: "issueWork", id: row.id, ownerUserId: row.authorId });

/**
 * Chats about an issue between teammates (the Chat tab of Notifications, an issue's Chat
 * section). Everything is the caller's as a member of the thread: anyone else's thread reads
 * as missing (api/chat/store.ts memberOf); asking someone in checks they are a teammate and
 * that the tracker shows them the issue (api/chat/access.ts).
 */
export const chatRouter = createRouter({
  /** Teammates who may be asked into a chat about this issue, and why the others can't. */
  candidates: protectedProcedure.input(z.object(onIssue)).query(({ ctx, input }) => candidates(ctx.user.id, input.connectionId, input.key)),

  /** A chat with these teammates about the issue: the one already there with exactly them, else a new one. */
  open: protectedProcedure.input(z.object({ ...onIssue, userIds: people })).mutation(async ({ ctx, input }) => {
    const out = await openThread(ctx.user.id, { connectionId: input.connectionId, key: input.key, userIds: input.userIds, origin: ctx.clientId });
    if (!out.reused) void record(ctx, "chat.open", { target: { type: "chat_thread", id: out.threadId }, after: { members: input.userIds.length + 1 } });
    return out;
  }),

  /** The caller's chats about one issue. */
  forIssue: protectedProcedure.input(z.object(onIssue)).query(({ ctx, input }) => threadsForIssue(ctx.user.id, input.connectionId, input.key)),

  /** The caller's chats, pinned first then the latest; `keep`: ones read under "Unread" that stay there. */
  threads: protectedProcedure
    .input(
      z.object({
        filter: z.enum(CHAT_FILTERS).default("all"),
        q: z.string().max(200).optional(),
        before: z.number().int().positive().optional(),
        beforeId: id.optional(),
        keep: z.array(id).max(CHAT_KEEP_MAX).optional(),
      }),
    )
    .query(({ ctx, input }) => listThreads(ctx.user.id, input)),

  /** One chat: its issue, members and where each has read to. */
  thread: protectedProcedure.input(z.object({ threadId: id })).query(({ ctx, input }) => threadView(ctx.user.id, input.threadId)),

  /** A page of a chat's messages, oldest first. */
  messages: protectedProcedure
    .input(z.object({ threadId: id, before: id.optional(), after: z.number().int().nonnegative().optional(), around: id.optional() }))
    .query(({ ctx, input }) => messages(ctx.user.id, input)),

  /** One message of a chat, as the thread shows it (what changed after an edit or a reaction). */
  message: protectedProcedure.input(z.object({ messageId: id })).query(({ ctx, input }) => message(ctx.user.id, input.messageId)),

  /** A message (a retry with the same nonce writes it once). */
  send: protectedProcedure
    .input(
      z.object({
        threadId: id,
        body: z.string().max(CHAT_BODY_MAX),
        refs: chatSendRefs.default([]),
        fileIds: z.array(id).max(CHAT_FILES_PER_MESSAGE).default([]),
        replyToId: id.optional(),
        clientNonce: z.string().min(8).max(64).regex(/^[\w-]+$/),
      }),
    )
    .mutation(({ ctx, input }) => {
      throttle(CHAT_LIMITS.send, String(ctx.user.id));
      // The message ends its writer's typing on the other side: typing again is told at once.
      CHAT_LIMITS.typing.reset(typingKey(ctx.user.id, input.threadId));
      return send(ctx.user.id, { ...input, origin: ctx.clientId });
    }),

  /** One's own message, rewritten. */
  edit: protectedProcedure.input(z.object({ messageId: id, body: z.string().max(CHAT_BODY_MAX) })).mutation(({ ctx, input }) => edit(ctx.user.id, input.messageId, input.body, ctx.clientId)),

  /** One's own message, removed (its line stays, marked). */
  remove: protectedProcedure.input(z.object({ messageId: id })).mutation(async ({ ctx, input }) => {
    await remove(ctx.user.id, input.messageId, ctx.clientId);
    void record(ctx, "chat.message.remove", { target: { type: "chat_message", id: input.messageId } });
  }),

  /** A reaction on or off. */
  react: protectedProcedure
    .input(z.object({ messageId: id, emoji: z.enum(CHAT_REACTIONS), on: z.boolean() }))
    .mutation(({ ctx, input }) => react(ctx.user.id, input.messageId, input.emoji, input.on, ctx.clientId)),

  /** Read up to this message (never moves back). */
  markRead: protectedProcedure.input(z.object({ threadId: id, messageId: id })).mutation(({ ctx, input }) => markRead(ctx.user.id, input.threadId, input.messageId, ctx.clientId)),

  /** "Is typing", told to the others now and never kept. */
  typing: protectedProcedure.input(z.object({ threadId: id })).mutation(async ({ ctx, input }) => {
    // Faster than this only repeats what the others already show.
    if (!fits(CHAT_LIMITS.typing, typingKey(ctx.user.id, input.threadId))) return;
    for (const userId of await typingTargets(ctx.user.id, input.threadId)) {
      publishEphemeral(userId, { type: "chat", threadId: input.threadId, change: "typing", by: ctx.user.id }, userId === ctx.user.id ? ctx.clientId : undefined);
    }
  }),

  /** More teammates in (each checked as when opening). */
  addMembers: protectedProcedure.input(z.object({ threadId: id, userIds: people })).mutation(async ({ ctx, input }) => {
    await addMembers(ctx.user.id, input.threadId, input.userIds, ctx.clientId);
    void record(ctx, "chat.members.add", { target: { type: "chat_thread", id: input.threadId }, after: { added: input.userIds.length } });
  }),

  /** Out of a chat; the last one out takes it away. */
  leave: protectedProcedure.input(z.object({ threadId: id })).mutation(async ({ ctx, input }) => {
    await leave(ctx.user.id, input.threadId, ctx.clientId);
    void record(ctx, "chat.leave", { target: { type: "chat_thread", id: input.threadId } });
  }),

  /** Resolved, or open again. */
  setState: protectedProcedure.input(z.object({ threadId: id, state: z.enum(CHAT_THREAD_STATES) })).mutation(({ ctx, input }) => setState(ctx.user.id, input.threadId, input.state, ctx.clientId)),

  /** The caller's own choices for a chat. */
  prefs: protectedProcedure
    .input(z.object({ threadId: id, muted: z.boolean().optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() }))
    .mutation(({ ctx, input }) => setPrefs(ctx.user.id, input.threadId, input, ctx.clientId)),

  /** A message written on the tracker as a comment, by the caller (once per message). */
  publish: protectedProcedure.input(z.object({ messageId: id })).mutation(async ({ ctx, input }) => {
    const out = await publish(ctx.user, input.messageId, ctx.clientId);
    void record(ctx, "chat.publish", { target: { type: "chat_message", id: input.messageId }, after: { issueKey: out.issueKey, connectionId: out.connectionId } });
    return { commentId: out.commentId };
  }),

  /** A message's files attached to the issue on the tracker, by the caller. */
  publishFiles: protectedProcedure.input(z.object({ messageId: id })).mutation(async ({ ctx, input }) => {
    const out = await publishFiles(ctx.user, input.messageId, ctx.clientId);
    void record(ctx, "chat.publish", { target: { type: "chat_message", id: input.messageId }, after: { issueKey: out.issueKey, connectionId: out.connectionId } });
    return { count: out.count };
  }),

  /** What the badges count. */
  unreadCount: protectedProcedure.query(({ ctx }) => unreadCount(ctx.user.id)),

  /** The thread's members as the AI's code host: who could host it now, and why the others can't (docs/work/ai-layer.md §8b). */
  aiHosts: permProcedure("useAi")
    .input(z.object({ threadId: id }))
    .query(({ ctx, input }) => hostsOf(ctx.user, input.threadId)),

  /** The AI into the chat, working with a member's code and AI settings (the opener's by default). */
  aiJoin: permProcedure("useAi")
    .input(z.object({ threadId: id, hostId: id.optional() }))
    .mutation(async ({ ctx, input }) => {
      const out = await aiJoin(ctx.user, input.threadId, input.hostId, ctx.clientId);
      ctx.audit.set({ target: { type: "chat_thread", id: input.threadId }, after: { hostId: out.hostId } });
      return out;
    }),

  /** Another member as the AI's code host. */
  aiHost: permProcedure("useAi")
    .input(z.object({ threadId: id, hostId: id }))
    .mutation(async ({ ctx, input }) => {
      await aiSetHost(ctx.user, input.threadId, input.hostId, ctx.clientId);
      ctx.audit.set({ target: { type: "chat_thread", id: input.threadId }, after: { hostId: input.hostId } });
    }),

  /** The AI out of the chat: any member may send it away, whether or not they use AI. */
  aiLeave: protectedProcedure.input(z.object({ threadId: id })).mutation(async ({ ctx, input }) => {
    if (await leaveAi(ctx.user.id, input.threadId, ctx.clientId)) void record(ctx, "chat.aiLeave", { target: { type: "chat_thread", id: input.threadId } });
  }),

  /** The AI asked about one of the caller's own messages: a turn for the code host, answered in the thread. */
  aiAsk: permProcedure("useAi")
    .input(z.object({ threadId: id, messageId: id }))
    .mutation(async ({ ctx, input }) => {
      const out = await aiAsk(ctx.user, input.threadId, input.messageId);
      ctx.audit.set({ target: { type: "chat_thread", id: input.threadId }, after: { runId: out.id } });
      return out;
    }),

  /**
   * A plan's open questions (some, or all) into a chat the caller is in, as a card (api/chat/workForward.ts):
   * only by someone who sees the plan.
   */
  forwardWork: protectedProcedure
    .input(
      z.object({
        threadId: id,
        planId: z.uuid(),
        questionIds: z.array(questionId).min(1).max(WORK_QUESTIONS_MAX).optional(),
        note: z.string().max(CHAT_BODY_MAX).default(""),
        clientNonce: nonce,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      throttle(CHAT_LIMITS.send, String(ctx.user.id));
      // No origin: the reply reaches the caller's own page too (this mutation isn't the thread's own send).
      const out = await forwardWork(ctx.user.id, input);
      await record(ctx, "work.question.forward", { target: workTarget(out.row), after: { issueKey: out.row.issueKey, number: out.row.number, questions: out.count, threadId: input.threadId, messageId: out.message.id } });
      return out.message;
    }),

  /** One question of a work card answered by a member of the chat, as their reply to the card. */
  answerWork: protectedProcedure
    .input(z.object({ messageId: id, planId: z.uuid(), questionId, answer: z.string().trim().min(1).max(WORK_LINE_MAX), clientNonce: nonce }))
    .mutation(async ({ ctx, input }) => {
      throttle(CHAT_LIMITS.send, String(ctx.user.id));
      const out = await answerWork(ctx.user.id, input);
      await record(ctx, "work.question.answer", {
        target: workTarget(out.row),
        after: { issueKey: out.row.issueKey, number: out.row.number, questionId: input.questionId, answered: true, outcome: out.outcome, via: "chat", threadId: out.reply.threadId, messageId: out.reply.id },
      });
      return out.reply;
    }),

  /** A message's work cards as they stand now (each question's state, who answered). */
  workCard: protectedProcedure.input(z.object({ messageId: id })).query(({ ctx, input }) => workCards(ctx.user.id, input.messageId)),

  /** Messages with this text in the caller's chats. */
  search: protectedProcedure.input(z.object({ q: z.string().trim().min(CHAT_SEARCH_MIN).max(200) })).query(({ ctx, input }) => search(ctx.user.id, input.q)),
});
