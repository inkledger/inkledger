// A chat turn's part of the request (docs/work/ai-layer.md §8b): read when the turn runs, so it
// holds what the thread says by then. Only the thread that asked (never another), and only what was
// written since the AI joined it (what came before was said without it), its newest lines up to a
// budget, files by name only; the plan it refines is the run's parent.
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { aiAnalyses, chatFiles, chatMessages, chatThreads, users, type AiAnalysis } from "@db/schema";
import { getDb } from "../../queries/connection";
import type { ChatTurnInput } from "./prompt";
import { askedByOf, resultOf } from "./store";

export { askedByOf };

/** Lines of the thread a turn reads at most, and their characters together. */
export const TRANSCRIPT_LINES = 80;
export const TRANSCRIPT_CHARS = 30_000;

/** A name as the request says it: one short line. */
const nameLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 80) || "?";

/** The thread's part of a turn's request, or null when the thread is gone or the AI left it. */
export async function chatTurnInput(run: AiAnalysis): Promise<ChatTurnInput | null> {
  if (run.chatThreadId === null || run.chatMessageId === null) return null;
  const db = getDb();
  const [thread] = await db.select({ aiSince: chatThreads.aiSince }).from(chatThreads).where(eq(chatThreads.id, run.chatThreadId)).limit(1);
  if (!thread?.aiSince) return null;
  const rows = await db
    .select({ id: chatMessages.id, authorId: chatMessages.authorId, authorKind: chatMessages.authorKind, body: chatMessages.body, createdAt: chatMessages.createdAt, name: users.displayName, username: users.username })
    .from(chatMessages)
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .where(and(eq(chatMessages.threadId, run.chatThreadId), eq(chatMessages.kind, "text"), isNull(chatMessages.deletedAt), gte(chatMessages.createdAt, thread.aiSince)))
    .orderBy(desc(chatMessages.id))
    .limit(TRANSCRIPT_LINES);
  // The message asked about, wherever it is in the thread (still there, still saying something).
  const [question] = await db
    .select({ body: chatMessages.body })
    .from(chatMessages)
    .where(and(eq(chatMessages.id, run.chatMessageId), eq(chatMessages.threadId, run.chatThreadId), isNull(chatMessages.deletedAt)))
    .limit(1);
  if (!question?.body.trim()) return null;
  const files = rows.length ? await db.select({ messageId: chatFiles.messageId, name: chatFiles.name }).from(chatFiles).where(inArray(chatFiles.messageId, rows.map((r) => r.id))) : [];
  const filesOf = new Map<number, string[]>();
  for (const f of files) if (f.messageId !== null) filesOf.set(f.messageId, [...(filesOf.get(f.messageId) ?? []), nameLine(f.name)]);
  const who = (r: (typeof rows)[number]) => (r.authorKind === "ai" ? "AI" : r.authorId === null ? "Someone" : nameLine(r.name || r.username || ""));
  const line = (r: (typeof rows)[number]) => {
    const attached = filesOf.get(r.id);
    return `[${who(r)}, ${r.createdAt.toISOString().slice(0, 16).replace("T", " ")}] ${r.body.trim()}${attached?.length ? ` (files: ${attached.join(", ")})` : ""}`;
  };
  // The newest lines that fit the budget, then oldest first.
  const kept: string[] = [];
  let size = 0;
  for (const r of rows) {
    const l = line(r);
    if (size + l.length + 1 > TRANSCRIPT_CHARS) break;
    kept.push(l);
    size += l.length + 1;
  }
  const askedBy = askedByOf(run);
  const [asker] = askedBy === null ? [] : await db.select({ name: users.displayName, username: users.username }).from(users).where(eq(users.id, askedBy)).limit(1);
  const [parent] = run.parentId === null ? [] : await db.select().from(aiAnalyses).where(eq(aiAnalyses.id, run.parentId)).limit(1);
  const plan = parent ? resultOf(parent) : null;
  return {
    plan: plan ? JSON.stringify(plan, null, 1) : null,
    transcript: kept.reverse().join("\n"),
    asker: asker ? nameLine(asker.name || asker.username || "") : "Someone",
    question: question.body.trim().slice(0, TRANSCRIPT_CHARS),
  };
}
