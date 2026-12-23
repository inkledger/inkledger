// The AI in an issue's chat (docs/work/ai-layer.md §8b, experimental): a member who may use it
// invites it; it works with one member's code and AI settings, the "code host" (by default whoever
// opened the thread), who pays for its turns their way (D1: the organisation's key too, when their
// policy says so). A member asks it about one of their own messages; the turn is an issue-planning
// run that reads this thread only, brings the issue's plan up to date and posts a reply. Any member
// may send it away; when its host leaves the thread, it leaves too. What it writes is read only by
// members who may use AI (api/chat/store.ts views).
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { aiAnalyses, chatMembers, chatMessages, chatThreads, users, type ChatThread, type Connection } from "@db/schema";
import { CHAT_AI_TURNS_PER_DAY, type ChatAiHost, type ChatAiLine } from "@contracts/chat";
import { ACTIVE_STATUSES } from "@contracts/aiPlanning";
import type { AiRefusal, PayMode } from "@contracts/ai";
import { t } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { holds, userById, withAccess, type Account } from "../queries/accounts";
import { aiAccessOf, loadAiState, refusalError, resolutionFor, type LoadedAi } from "../ai/registry";
import { servedLocally } from "../ai/resolve";
import { aiEnabled } from "../ai/settings";
import { enqueue, finish, issueRowOf, latestDone, QUEUE_CAP, replyOf, resultOf, SERVER_PAY_MODES, type IssueRow } from "../ai/planning/store";
import { scopeFor } from "../ai/planning/scopes";
import { askedByOf } from "../ai/planning/chatTurn";
import { CHAT_REPLY_MAX } from "../ai/planning/schema";
import { plainLine } from "../ai/planning/publish";
import { kickPlanning } from "../ai/planning/worker";
import { connectionsTo, ownIssueRow } from "./access";
import { activeMemberIds, memberOf, tell } from "./store";

const DAY_MS = 86_400_000;
/** A character a line holds: anything but a control character (a new line and a tab stay). */
const shown = (ch: string) => {
  const c = ch.charCodeAt(0);
  return c === 9 || c === 10 || (c >= 32 && c !== 127);
};

const refused = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });

/** Whether this person may bring the AI into a chat and ask it: the permission and the chat agent in their policy. */
export async function mayUseChatAi(user: Account): Promise<boolean> {
  return holds(user, "useAi") && (await aiAccessOf(user)).features.chatAgent;
}

async function requireChatAi(user: Account): Promise<void> {
  if (!(await aiEnabled())) throw refusalError("off");
  if (!(await mayUseChatAi(user))) throw refused(t("server.chat.ai.notAllowed"));
}

/**
 * Why a member can't host the AI: an AI refusal, not in the thread, the issue not in their
 * catalogue, or their own key paying (only they may make themselves host then).
 */
export type HostProblem = AiRefusal | "notMember" | "noIssue" | "ownKey";
type Ready = { ok: true; host: Account; conn: Connection; row: IssueRow; payMode: PayMode };
type HostState = Ready | { ok: false; problem: HostProblem };

/**
 * Whether a member can host the AI in a thread now: in it, may use the chat agent and has a way
 * to run it, holds the issue in their own catalogue on a live connection, and its project is set
 * up for issue planning.
 */
export async function hostState(hostId: number, thread: ChatThread, loaded?: LoadedAi): Promise<HostState> {
  const [member] = await getDb()
    .select({ userId: chatMembers.userId })
    .from(chatMembers)
    .where(and(eq(chatMembers.threadId, thread.id), eq(chatMembers.userId, hostId), isNull(chatMembers.leftAt)))
    .limit(1);
  const found = member ? await userById(hostId) : undefined;
  if (!found || found.disabledAt) return { ok: false, problem: "notMember" };
  const host = await withAccess(found);
  if (!holds(host, "useAi")) return { ok: false, problem: "forbidden" };
  const r = await resolutionFor(host, "chatAgent", loaded);
  if (!r.ok) return { ok: false, problem: r.refusal };
  const conn = (await connectionsTo([hostId], thread, thread.issueRemoteId)).get(hostId);
  const own = conn ? await ownIssueRow(hostId, conn.id, thread.issueRemoteId, thread.issueKey) : null;
  const row = conn && own && own.remoteId === thread.issueRemoteId ? await issueRowOf(hostId, conn.id, own.key) : null;
  if (!conn || !row) return { ok: false, problem: "noIssue" };
  if (!(await scopeFor({ trackerType: thread.trackerType, trackerBase: thread.trackerBase }, row.projectKey))) return { ok: false, problem: "noScope" };
  return { ok: true, host, conn, row, payMode: r.payMode };
}

/**
 * A member as host chosen by `by`: someone whose own API key would pay becomes host only by their
 * own choice (the organisation's key has its caps; a desktop runs someone else's question only with
 * its standing consent).
 */
async function hostChosenBy(hostId: number, thread: ChatThread, by: number, loaded?: LoadedAi): Promise<HostState> {
  const s = await hostState(hostId, thread, loaded);
  return s.ok && s.payMode === "personal" && hostId !== by ? { ok: false, problem: "ownKey" } : s;
}

/** Whether the AI's host chose themselves (the latest line that named them was theirs). */
async function hostChoseThemselves(threadId: number, hostId: number): Promise<boolean> {
  const [named] = await getDb()
    .select({ by: chatMessages.authorId })
    .from(chatMessages)
    .where(and(eq(chatMessages.threadId, threadId), eq(chatMessages.authorKind, "ai"), eq(chatMessages.kind, "system"), sql`${chatMessages.aiLine}::jsonb->>'kind' IN ('joined', 'host')`))
    .orderBy(desc(chatMessages.id))
    .limit(1);
  return named?.by === hostId;
}

/** The thread's members as code hosts: who could host the AI now, and why the others can't. */
export async function hostsOf(user: Account, threadId: number): Promise<ChatAiHost[]> {
  const { thread } = await memberOf(user.id, threadId);
  // Asked only to bring the AI in or change its host: who may do that.
  await requireChatAi(user);
  const ids = await activeMemberIds(threadId);
  if (ids.length === 0) return [];
  const names = new Map((await getDb().select({ id: users.id, name: users.displayName, username: users.username }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name || u.username || ""]));
  // The server's side read once for every member.
  const loaded = await loadAiState({ localModel: servedLocally("chatAgent") });
  return Promise.all(
    ids.map(async (id) => {
      const s = await hostChosenBy(id, thread, user.id, loaded);
      return { userId: id, name: names.get(id) ?? "", ready: s.ok, problem: s.ok ? null : s.problem };
    }),
  );
}

/** A line the AI's presence writes (an event: a system line, by whoever did it), or its words (a text line, no author). */
async function aiLine(threadId: number, line: ChatAiLine, o: { by?: number; body?: string; runId?: number; replyToId?: number | null; at?: Date } = {}): Promise<number | null> {
  const words = line.kind === "questions" || line.kind === "reply";
  const at = o.at ?? new Date();
  const [m] = await getDb()
    .insert(chatMessages)
    .values({
      threadId,
      authorId: words ? null : (o.by ?? null),
      authorKind: "ai",
      kind: words ? "text" : "system",
      body: o.body ?? "",
      aiLine: JSON.stringify(line),
      aiRunId: o.runId ?? null,
      replyToId: o.replyToId ?? null,
      createdAt: at,
    })
    .onConflictDoNothing()
    .returning({ id: chatMessages.id });
  if (!m) return null;
  // Words are news: the thread moves up, opens again, and comes back to whoever archived it.
  await getDb()
    .update(chatThreads)
    .set(words ? { lastMessageAt: at, state: "open", resolvedBy: null, resolvedAt: null } : { lastMessageAt: at })
    .where(eq(chatThreads.id, threadId));
  if (words) await getDb().update(chatMembers).set({ archivedAt: null }).where(and(eq(chatMembers.threadId, threadId), isNull(chatMembers.leftAt)));
  return m.id;
}

/**
 * The AI's words as a chat line holds them: plain text line by line (links and images reduced to
 * their words, addresses removed, as in a published plan), no control characters, at most two
 * line breaks in a row, at most a reply's length.
 */
export function aiWords(s: string): string {
  return [...s.replace(/\r\n?/g, "\n")]
    .filter(shown)
    .join("")
    .split("\n")
    .map((l) => plainLine(l, "plain"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, CHAT_REPLY_MAX);
}

/** The AI's turns waiting or under way in a thread, ended (the AI left, its host changed, the thread closed). */
export async function endTurns(threadId: number): Promise<number> {
  const active = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(eq(aiAnalyses.chatThreadId, threadId), inArray(aiAnalyses.status, [...ACTIVE_STATUSES])));
  for (const run of active) await finish(run, "cancelled", "chatGone");
  return active.length;
}

/** Why someone can't host the AI, as the error says it. */
function hostRefusal(s: HostState | null): TRPCError {
  if (!s || s.ok) return refused(t("server.chat.ai.noHost"));
  if (s.problem === "notMember") return new TRPCError({ code: "NOT_FOUND", message: t("server.chat.ai.hostNotMember") });
  if (s.problem === "noIssue") return refused(t("server.chat.ai.hostNoIssue"));
  if (s.problem === "noScope") return refused(t("server.ai.noScope"));
  if (s.problem === "forbidden") return refused(t("server.chat.ai.hostCant"));
  if (s.problem === "ownKey") return refused(t("server.chat.ai.hostOwnKey"));
  return refusalError(s.problem);
}

/**
 * The AI into a thread, with a code host: the one asked for, else whoever opened the thread, else
 * the caller, whoever can host it now. It starts with the open questions of the issue's plan.
 */
export async function join(user: Account, threadId: number, hostId: number | undefined, origin?: string): Promise<{ hostId: number }> {
  const { thread } = await memberOf(user.id, threadId);
  await requireChatAi(user);
  if (thread.aiSince) throw new TRPCError({ code: "CONFLICT", message: t("server.chat.ai.already") });
  const tried = hostId !== undefined ? [hostId] : [...new Set([thread.createdBy, user.id].filter((id): id is number => id !== null))];
  let ready: Ready | null = null;
  let first: HostState | null = null;
  for (const id of tried) {
    const s = await hostChosenBy(id, thread, user.id);
    first ??= s;
    if (s.ok) {
      ready = s;
      break;
    }
  }
  if (!ready) throw hostRefusal(first);
  const now = new Date();
  const [joined] = await getDb()
    .update(chatThreads)
    .set({ aiSince: now, aiHostId: ready.host.id })
    .where(and(eq(chatThreads.id, threadId), isNull(chatThreads.aiSince)))
    .returning({ id: chatThreads.id });
  if (!joined) throw new TRPCError({ code: "CONFLICT", message: t("server.chat.ai.already") });
  await aiLine(threadId, { kind: "joined", host: ready.host.id }, { by: user.id, at: now });
  // The plan's open questions, when there is a plan and it has some.
  const plan = await latestDone({ trackerType: thread.trackerType, trackerBase: thread.trackerBase, remoteId: thread.issueRemoteId });
  const questions = plan ? (resultOf(plan)?.openQuestions ?? []) : [];
  if (plan && questions.length) {
    await aiLine(threadId, { kind: "questions", version: plan.version }, { body: aiWords(questions.map((q, i) => `${i + 1}. ${q}`).join("\n")), at: new Date(now.getTime() + 1) });
  }
  await tell(threadId, "members", user.id, { origin });
  await tell(threadId, "message", user.id, { origin });
  return { hostId: ready.host.id };
}

/** Another member as the AI's code host (their code and settings from the next turn; turns under way end). */
export async function setHost(user: Account, threadId: number, hostId: number, origin?: string): Promise<void> {
  const { thread } = await memberOf(user.id, threadId);
  await requireChatAi(user);
  if (!thread.aiSince) throw refused(t("server.chat.ai.absent"));
  if (thread.aiHostId === hostId) return;
  const s = await hostChosenBy(hostId, thread, user.id);
  if (!s.ok) throw hostRefusal(s);
  const [moved] = await getDb()
    .update(chatThreads)
    .set({ aiHostId: hostId })
    .where(and(eq(chatThreads.id, threadId), sql`${chatThreads.aiSince} IS NOT NULL`))
    .returning({ id: chatThreads.id });
  if (!moved) throw refused(t("server.chat.ai.absent"));
  await endTurns(threadId);
  await aiLine(threadId, { kind: "host", host: hostId }, { by: user.id });
  await tell(threadId, "members", user.id, { origin });
  await tell(threadId, "message", user.id, { origin });
}

/** The AI out of a thread, by any member (whether or not they use AI): its turns end, its lines stay. */
export async function leaveAi(userId: number, threadId: number, origin?: string): Promise<boolean> {
  const { thread } = await memberOf(userId, threadId);
  if (!thread.aiSince) return false;
  const [left] = await getDb()
    .update(chatThreads)
    .set({ aiSince: null, aiHostId: null })
    .where(and(eq(chatThreads.id, threadId), sql`${chatThreads.aiSince} IS NOT NULL`))
    .returning({ id: chatThreads.id });
  if (!left) return false;
  await endTurns(threadId);
  await aiLine(threadId, { kind: "left", why: "removed" }, { by: userId });
  await tell(threadId, "members", userId, { origin });
  await tell(threadId, "message", userId, { origin });
  return true;
}

/** The AI's code host left the thread: the AI leaves with them. */
export async function hostLeft(threadId: number, hostId: number): Promise<void> {
  const [left] = await getDb()
    .update(chatThreads)
    .set({ aiSince: null, aiHostId: null })
    .where(and(eq(chatThreads.id, threadId), eq(chatThreads.aiHostId, hostId)))
    .returning({ id: chatThreads.id });
  if (!left) return;
  await endTurns(threadId);
  await aiLine(threadId, { kind: "left", why: "hostLeft" }, { by: hostId });
  await tell(threadId, "members", hostId);
  await tell(threadId, "message", hostId);
}

/**
 * The AI asked about one of the caller's own messages: a turn queued for the code host, paid their
 * way. Once per message; one turn at a time per issue (any analysis under way holds it); a
 * thread asks at most CHAT_AI_TURNS_PER_DAY times a day.
 */
export async function ask(user: Account, threadId: number, messageId: number, now = Date.now()): Promise<{ id: number }> {
  const { thread } = await memberOf(user.id, threadId);
  // The message first: one of another thread reads as missing, whatever else holds.
  const [m] = await getDb().select().from(chatMessages).where(and(eq(chatMessages.id, messageId), eq(chatMessages.threadId, threadId))).limit(1);
  if (!m) throw new TRPCError({ code: "NOT_FOUND", message: t("server.chat.notFound") });
  if (m.authorId !== user.id || m.authorKind !== "person" || m.kind !== "text" || m.deletedAt || !m.body.trim()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: t("server.chat.ai.notYourMessage") });
  }
  await requireChatAi(user);
  if (!thread.aiSince) throw refused(t("server.chat.ai.absent"));
  if (thread.aiHostId === null) throw refused(t("server.chat.ai.noHost"));
  const [asked] = await getDb()
    .select({ id: aiAnalyses.id })
    .from(aiAnalyses)
    .where(and(eq(aiAnalyses.chatMessageId, messageId), notInArray(aiAnalyses.status, ["failed", "cancelled", "superseded"])))
    .limit(1);
  if (asked) throw new TRPCError({ code: "CONFLICT", message: t("server.chat.ai.asked") });
  const [{ n }] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(aiAnalyses)
    .where(and(eq(aiAnalyses.chatThreadId, threadId), gt(aiAnalyses.createdAt, new Date(now - DAY_MS))));
  if (Number(n) >= CHAT_AI_TURNS_PER_DAY) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: t("server.chat.ai.tooMany", { count: CHAT_AI_TURNS_PER_DAY }) });
  const s = await hostState(thread.aiHostId, thread);
  if (!s.ok) throw hostRefusal(s);
  // Paid with the host's own key now (their settings may have changed since): only if they chose to host.
  if (s.payMode === "personal" && user.id !== s.host.id && !(await hostChoseThemselves(threadId, s.host.id))) throw hostRefusal({ ok: false, problem: "ownKey" });
  const out = await enqueue(s.host, s.conn, s.row, "chat", { force: true, chat: { threadId, messageId, askedBy: user.id } });
  if (out.kind === "refused") throw hostRefusal({ ok: false, problem: out.refusal });
  if (out.kind === "full") throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: t("server.ai.queueFull", { count: QUEUE_CAP }) });
  if (out.kind !== "queued") throw new TRPCError({ code: "CONFLICT", message: t("server.chat.ai.busy") });
  if (SERVER_PAY_MODES.includes(out.run.payMode as never)) kickPlanning();
  return { id: out.run.id };
}

/** A turn waiting or under way: the thread's members see the AI busy (or not any more). */
export async function tellBusy(threadId: number): Promise<void> {
  await tell(threadId, "members", 0);
}

/**
 * A chat turn that ended, in its thread: the reply (to the message it was asked about), or why
 * there is none. Once per turn whoever calls (the line is unique per run); nothing when the thread
 * is gone or the AI left it (the turn ended for that).
 */
export async function landTurn(runId: number): Promise<void> {
  const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, runId)).limit(1);
  if (!run || run.trigger !== "chat" || run.chatThreadId === null) return;
  if (ACTIVE_STATUSES.includes(run.status as never)) return;
  const threadId = run.chatThreadId;
  const [thread] = await getDb().select({ id: chatThreads.id }).from(chatThreads).where(eq(chatThreads.id, threadId)).limit(1);
  if (!thread) return;
  let id: number | null;
  const reply = run.status === "done" ? aiWords(replyOf(run) ?? "") : "";
  if (reply) {
    id = await aiLine(threadId, { kind: "reply", version: run.version, askedBy: askedByOf(run) }, { body: reply, runId: run.id, replyToId: run.chatMessageId, at: run.finishedAt ?? new Date() });
  } else {
    if (run.errorCode === "chatGone") return;
    id = await aiLine(threadId, { kind: "failed", problem: run.status === "done" ? "badOutput" : (run.errorCode ?? run.status) }, { runId: run.id });
  }
  await tell(threadId, "members", 0);
  if (id !== null) await tell(threadId, "message", 0, { messageId: id });
}
