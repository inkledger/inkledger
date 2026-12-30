// The Desk's chat (docs/work/desk.md, batches 4c and 4d): a conversation with the local
// model about the issues shown on the desk. The context is built here from the issues'
// agent copies (the user's own only); the conversation itself lives in the page.
// The code isn't read here: the model asks for tools, this route hands the calls to the page,
// which has them read (code.ts) and posts again with the results. Whether those may still be
// shown to the model is asked again right before each round goes to it.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { containers, issues, type User } from "@db/schema";
import { DESK_MAX_PANES, deskIssues, deskPaneSchema, emptySlotSchema, type DeskPane, type ReadableSlot } from "@contracts/desk";
import {
  DESK_CHAT_KEPT_TURNS,
  DESK_CHAT_PATH,
  DESK_CHAT_REACH_PATH,
  DESK_CHAT_ROUNDS,
  DESK_CHAT_TURN_CHARS,
  DESK_CODE_CHARS,
  DESK_CODE_TOOLS,
  DESK_FOUND_CHARS,
  DESK_FOUND_MAX,
  type DeskChatIssue,
  type DeskChatReach,
  type DeskChatToolCall,
  type DeskChatWire,
  type DeskCodeTool,
} from "@contracts/deskChat";
import { CODE_ROOT } from "@contracts/code";
import { CODE_TOOLS } from "@contracts/codeTools";
import { issueMarkdown } from "@contracts/issueCopy";
import { emptyDoc } from "@contracts/richtext";
import { t } from "@contracts/i18n";
import { currentLocale } from "@contracts/i18n/core";
import { restUser } from "../context";
import { getDb } from "../queries/connection";
import { issueAt } from "../queries/issueAt";
import { ownConnection } from "../providers/connections";
import { fromMarkdown } from "../providers/core/richtext";
import { agentCopy } from "../issues/agentCopy";
import { toolCallsInText, withoutThinking } from "../ai/providers/ollama";
import { aiErrorText, aiFor, refusalText, type AiChoice } from "../ai/registry";
import { AiError, type AiToolCall, type AiWireMessage } from "../ai/types";
import { deskChatSystem, deskChatTools, languageReminder, NO_STEPS_LEFT, WITHHELD, type DeskChatCode } from "../ai/prompts/deskChat";
import { deskRepos, marksSchema, openNow } from "./code";
import { createRateLimiter } from "../lib/security";
import { isShuttingDown } from "../lib/shutdown";
import { keepAlive } from "../lib/sse";

/** An issue's share of the context: six issues stay well inside the window asked for. */
const ISSUE_CHARS = 8_000;
/** Six issues at their longest, the instructions and a few turns (tokens). */
const NUM_CTX = 24_576;
/** With code: the issues, the tool rounds (compacted by the page) or what it found (tokens). */
const NUM_CTX_CODE = 32_768;
/** The turns sent back: the latest ones (an older question falls out first). */
const KEPT_TURNS = DESK_CHAT_KEPT_TURNS;
const TURN_CHARS = DESK_CHAT_TURN_CHARS;
/** Tool calls in one round, and the size of one call's arguments (chars). */
const CALLS_PER_ROUND = 6;
const CALL_CHARS = 2_000;
/** Everything a request carries (chars): the page compacts old tool results well below. */
const TOTAL_CHARS = 160_000;
/** How often the answer so far goes out drawn as a document (`draft`), while it is written. */
const DRAFT_MS = 150;
/** A tool round's context: the issues as read for its question, for this long. */
const CONTEXT_MS = 120_000;

/** A person asks a few questions a minute; a loop is stopped. */
const limiter = createRateLimiter(12, 60_000);
/** Each question may take up to DESK_CHAT_ROUNDS rounds: counted apart, still bounded. */
const roundLimiter = createRateLimiter(12 * DESK_CHAT_ROUNDS, 60_000);
/** Answers being written for one user at once (a few tabs). */
const STREAMS_PER_USER = 3;
const streams = new Map<number, number>();
/** How long tools asked for may take to come back as a round. */
const ROUND_MS = 10 * 60_000;

/**
 * The rounds this server asked for (a `tool_calls` event), per user: only those count as
 * rounds. A request that merely carries tool results is a question for the limits.
 */
const owedRounds = new Map<number, { count: number; until: number }>();
function oweRound(userId: number): void {
  const now = Date.now();
  const owed = owedRounds.get(userId);
  owedRounds.set(userId, { count: (owed && owed.until > now ? owed.count : 0) + 1, until: now + ROUND_MS });
}
function takeRound(userId: number): boolean {
  const owed = owedRounds.get(userId);
  if (!owed || owed.until <= Date.now()) {
    owedRounds.delete(userId);
    return false;
  }
  if (owed.count <= 1) owedRounds.delete(userId);
  else owedRounds.set(userId, { ...owed, count: owed.count - 1 });
  return true;
}

/**
 * The model's context: every issue shown on the desk (empty slots and parked issues
 * left out), as its agent copy. NOT_FOUND when any of them isn't the user's. An issue
 * whose description can't be read now (the tracker away) goes in with its header alone.
 */
export async function deskChatContext(
  user: User,
  desk: { panes: readonly ReadableSlot[]; parked?: readonly DeskPane[] },
  o: { origin: string },
): Promise<{ issues: DeskChatIssue[]; markdown: string }> {
  const seen = new Set<string>();
  const shown = deskIssues(desk)
    .filter(p => !seen.has(`${p.connectionId}:${p.key}`) && seen.add(`${p.connectionId}:${p.key}`))
    .slice(0, DESK_MAX_PANES);
  const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.issues.notFound") });
  const rows = await Promise.all(
    shown.map(async pane => {
      await ownConnection(user.id, pane.connectionId).catch(() => {
        throw notFound();
      });
      const [row] = await getDb()
        .select({ summary: issues.summary, status: issues.status, issueType: issues.issueType, url: issues.url })
        .from(issues)
        .where(issueAt(user.id, pane.connectionId, pane.key))
        .limit(1);
      if (!row) throw notFound();
      return { pane, row };
    }),
  );
  const parts = await Promise.all(
    rows.map(async ({ pane, row }) => {
      const markdown = await agentCopy(user, pane.key, { connectionId: pane.connectionId, minutes: 60, origin: o.origin, depth: 2 })
        .then(copy => copy.markdown)
        .catch(() => issueMarkdown({ key: pane.key, title: row.summary, url: row.url, status: row.status, type: row.issueType || null }, emptyDoc(), [], 2));
      return markdown.length > ISSUE_CHARS ? `${markdown.slice(0, ISSUE_CHARS)}\n\n(cut here: the issue goes on)\n` : markdown;
    }),
  );
  return {
    issues: rows.map(({ pane, row }) => ({ connectionId: pane.connectionId, key: pane.key, title: row.summary })),
    markdown: parts.join("\n---\n\n"),
  };
}

/** The simulator's answer (OLLAMA_SIMULATOR): the same every time, citing every issue. */
export function simulatedAnswer(context: readonly DeskChatIssue[], question: string): string {
  const keys = context.map(i => i.key);
  return [
    `## ${keys.join(", ")}`,
    "",
    `You asked: *${question.replace(/[*_`[\]<>\\]/g, "").slice(0, 120)}*. This is a simulated answer, written without a model.`,
    "",
    ...context.map(i => `- **${i.key}**: ${i.title.replace(/[*_`[\]<>\\]/g, "")}`),
    "",
    "### What to do first",
    "",
    ...keys.map((key, n) => `${n + 1}. Look at ${key} and write down what it needs next.`),
    "",
    "Every issue above comes from your desk; nothing else was read.",
  ].join("\n");
}


const plain = (text: string) => text.replace(/[*_`[\]<>\\]/g, "");

/**
 * The simulator's model (OLLAMA_SIMULATOR) with code in reach: a scripted round. Tools
 * offered and none run yet: it greps the first repository for the first key; with a
 * result (or what the page found) it answers citing its first line.
 */
function simulatedCode(context: readonly DeskChatIssue[], current: readonly DeskChatWire[], code: DeskChatCode): string | AiToolCall[] | null {
  const key = context[0]?.key ?? "";
  const results = current.filter(m => m.role === "tool");
  if (code.mode === "tools" && code.tools.includes("code_grep") && code.repos.length && !results.length)
    return [{ name: "code_grep", arguments: { pattern: key, path: `${CODE_ROOT}${code.repos[0].folder}/`, output_mode: "content" } }];
  const found = results.length ? results[results.length - 1].content : code.mode === "found" ? code.found : null;
  if (found === null) return null;
  const line = found.split("\n").find(l => l.trim() && !l.startsWith("#")) ?? "(nothing)";
  return [
    `## ${key}`,
    "",
    `The code was searched for **${key}**. This is a simulated answer, written without a model.`,
    "",
    `- ${plain(line).slice(0, 200)}`,
    "",
    "Every line above comes from the repositories this server keeps.",
  ].join("\n");
}

/** The tools a page opened before 0.3.7 ran on the person's computer: its rounds are read, and left out (ownRounds). */
const toolName = z.enum([...DESK_CODE_TOOLS, ...CODE_TOOLS]);
const toolCall = z.object({ name: toolName, arguments: z.record(z.string(), z.unknown()) }).refine(c => JSON.stringify(c.arguments).length <= CALL_CHARS);
const wire = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: z.string().trim().min(1).max(TURN_CHARS) }),
  z.object({ role: z.literal("assistant"), content: z.string().max(TURN_CHARS), tool_calls: z.array(toolCall).min(1).max(CALLS_PER_ROUND).optional() }),
  z.object({ role: z.literal("tool"), name: toolName, content: z.string().max(DESK_CODE_CHARS), marks: marksSchema.optional() }),
]);
type SentWire = z.output<typeof wire>;
const requestSchema = z
  .object({
    panes: z.array(z.union([deskPaneSchema, emptySlotSchema])).max(20),
    messages: z.preprocess(trimEarlier, z.array(wire).min(1).max(200)),
    // Left out by an older page, whose own `tools`, `repos` and `extracts` say nothing here.
    code: z
      .object({
        tools: z.array(z.enum(DESK_CODE_TOOLS)).max(DESK_CODE_TOOLS.length),
        found: z.array(z.object({ label: z.string().max(400), text: z.string().max(DESK_FOUND_CHARS), marks: marksSchema })).max(DESK_FOUND_MAX).optional(),
      })
      .optional(),
  })
  .refine(b => wellFormed(b.messages) && (b.code?.found ?? []).reduce((n, f) => n + f.label.length + f.text.length, 0) <= DESK_FOUND_CHARS);

const isDeskTool = (name: string): name is DeskCodeTool => (DESK_CODE_TOOLS as readonly string[]).includes(name);
/**
 * The conversation with only the rounds this server read: one of an older page (its tools ran on the
 * person's computer, and its results don't say what they were read from) is left out whole.
 */
function ownRounds(messages: readonly SentWire[]): DeskChatWire[] {
  const out: DeskChatWire[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") continue;
    if (m.role === "user" || !m.tool_calls) {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const calls = m.tool_calls.flatMap((c): DeskChatToolCall[] => (isDeskTool(c.name) ? [{ name: c.name, arguments: c.arguments }] : []));
    const results = messages.slice(i + 1, i + 1 + m.tool_calls.length).flatMap((r): DeskChatWire[] => (r.role === "tool" && isDeskTool(r.name) && r.marks ? [{ role: "tool", name: r.name, content: r.content, marks: r.marks }] : []));
    if (calls.length === m.tool_calls.length && results.length === calls.length) out.push({ role: "assistant", content: m.content, tool_calls: calls }, ...results);
  }
  return out;
}

const weight = (m: unknown): number => {
  if (typeof m !== "object" || m === null) return 0;
  const content = "content" in m && typeof m.content === "string" ? m.content.length : 0;
  return content + ("tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
};
const isTurn = (m: unknown): m is { role: "user" | "assistant"; content: string } =>
  typeof m === "object" &&
  m !== null &&
  "role" in m &&
  (m.role === "user" || (m.role === "assistant" && !("tool_calls" in m && m.tool_calls))) &&
  "content" in m &&
  typeof m.content === "string" &&
  m.content.trim() !== "";

/**
 * The turns before the last question cut to those the model is sent (keptMessages), each
 * at most TURN_CHARS, the oldest out until the whole fits: a long chat (or a long answer
 * in it) is never refused for turns nobody reads. The current question is checked whole.
 */
function trimEarlier(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const list: unknown[] = raw;
  const at = list.map((m: unknown) => (typeof m === "object" && m !== null && "role" in m ? m.role : null)).lastIndexOf("user");
  if (at <= 0) return raw;
  const current = list.slice(at);
  const earlier = list
    .slice(0, at)
    .filter(isTurn)
    .map(m => ({ role: m.role, content: m.content.slice(0, TURN_CHARS) }))
    .slice(-(KEPT_TURNS - 1));
  let total = [...earlier, ...current].reduce<number>((n, m) => n + weight(m), 0);
  while (earlier.length && total > TOTAL_CHARS) total -= weight(earlier.shift());
  return [...earlier, ...current];
}

/**
 * A conversation that can be sent: it ends with a question or a tool result; an answer
 * says something or calls tools; each call has exactly its result, right after it; the
 * current question took DESK_CHAT_ROUNDS rounds at most; the whole is bounded.
 */
function wellFormed(messages: readonly SentWire[]): boolean {
  const last = messages[messages.length - 1];
  if (last?.role !== "user" && last?.role !== "tool") return false;
  if (messages.reduce((n, m) => n + m.content.length + (m.role === "assistant" && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0) > TOTAL_CHARS) return false;
  let owed = 0;
  for (const m of messages) {
    if (m.role === "tool") {
      if (owed === 0) return false;
      owed--;
    } else {
      if (owed > 0) return false;
      if (m.role === "assistant") {
        if (!m.content.trim() && !m.tool_calls) return false;
        owed = m.tool_calls?.length ?? 0;
      }
    }
  }
  return owed === 0 && rounds(currentQuestion(messages)) <= DESK_CHAT_ROUNDS;
}

const lastQuestionAt = (messages: readonly { role: string }[]) => messages.map(m => m.role).lastIndexOf("user");
/** The last question and its tool rounds. */
const currentQuestion = <M extends { role: string }>(messages: readonly M[]): M[] => messages.slice(Math.max(0, lastQuestionAt(messages)));
const rounds = (current: readonly SentWire[]) => current.filter(m => m.role === "assistant" && m.tool_calls).length;

/** The turns sent to the model: the latest earlier ones (questions and answers alone), then the current question whole. */
function keptMessages(messages: readonly DeskChatWire[]): DeskChatWire[] {
  const at = lastQuestionAt(messages);
  const earlier = messages.slice(0, at).filter(m => m.role === "user" || (m.role === "assistant" && !m.tool_calls && m.content.trim()));
  const kept = earlier.slice(-(KEPT_TURNS - 1));
  return [...(kept[0]?.role === "assistant" ? kept.slice(1) : kept), ...messages.slice(at)];
}

/** A message in Ollama's shape: tool calls under `function`, a result named by `tool_name`. */
function toOllama(m: DeskChatWire): AiWireMessage {
  if (m.role === "tool") return { role: "tool", tool_name: m.name, content: m.content };
  if (m.role === "assistant") return m.tool_calls ? { role: "assistant", content: m.content, tool_calls: m.tool_calls.map(c => ({ function: c })) } : { role: "assistant", content: m.content };
  return { role: "user", content: m.content };
}

const failure = (e: unknown) => (e instanceof AiError ? aiErrorText(e).message : t("server.ideas.llmUnreachable"));

/** The context a question read, kept a short while for its tool rounds (the trackers asked once). */
const contexts = new Map<string, { value: Awaited<ReturnType<typeof deskChatContext>>; until: number }>();
async function roundContext(user: User, desk: { panes: readonly ReadableSlot[] }, origin: string, fresh: boolean) {
  const key = `${user.id}:${JSON.stringify(deskIssues(desk).map(p => [p.connectionId, p.key]))}`;
  const now = Date.now();
  const cached = contexts.get(key);
  if (!fresh && cached && cached.until > now) return cached.value;
  const value = await deskChatContext(user, desk, { origin });
  for (const [k, v] of contexts) if (v.until <= now || contexts.size > 50) contexts.delete(k);
  contexts.set(key, { value, until: now + CONTEXT_MS });
  return value;
}

/** The user's own issues among these panes, and their projects. */
async function shownIssues(user: User, panes: readonly ReadableSlot[]) {
  const shown = deskIssues({ panes }).slice(0, DESK_MAX_PANES);
  if (!shown.length) return { projects: [], issues: [] };
  const rows = await getDb()
    .select({ connectionId: issues.connectionId, key: issues.key, summary: issues.summary, containerId: issues.containerId })
    .from(issues)
    .where(and(eq(issues.userId, user.id), inArray(issues.key, shown.map(p => p.key))));
  const mine = shown.flatMap(p => rows.filter(r => r.connectionId === p.connectionId && r.key === p.key));
  const ids = [...new Set(mine.flatMap(r => (r.containerId ? [r.containerId] : [])))];
  const projects = ids.length
    ? await getDb()
        .select({ id: containers.id, key: containers.key, name: containers.name })
        .from(containers)
        .where(and(inArray(containers.id, ids), isNotNull(containers.key)))
        .orderBy(asc(containers.key))
    : [];
  return { projects, issues: mine.map(r => ({ key: r.key, title: r.summary })) };
}

/** What the chat can reach for the issues shown: the repositories open to the person, and the model. */
async function deskChatReach(user: User, ai: AiChoice, panes: readonly ReadableSlot[]): Promise<DeskChatReach> {
  const [tools, shown] = await Promise.all([ai.ok && ai.provider.tools(), shownIssues(user, panes)]);
  return {
    model: { on: ai.ok, tools },
    projects: shown.projects.map(p => ({ containerId: p.id, key: p.key, name: p.name, repos: [] })),
    issues: shown.issues,
    code: await deskRepos(user, shown.projects.map(p => p.key)),
  };
}

/**
 * The code this round goes to the model with, and the conversation, as they may be shown now: a text
 * from a repository no longer open to the person, or by other rules, is withheld. Asked right before
 * the model is, whatever was open when the text was read.
 */
async function codeNow(user: User, body: { panes: readonly ReadableSlot[]; code?: NonNullable<z.output<typeof requestSchema>["code"]> }, messages: readonly DeskChatWire[], stepsLeft: boolean) {
  const { projects } = body.code ? await shownIssues(user, body.panes) : { projects: [] };
  const marked = messages.some(m => m.role === "tool" && m.marks.length > 0) || (body.code?.found ?? []).some(f => f.marks.length > 0);
  const [reach, open] = await Promise.all([body.code ? deskRepos(user, projects.map(p => p.key)) : null, marked ? openNow(user) : () => true]);
  const shown = messages.map(m => (m.role === "tool" && !open(m.marks) ? { ...m, content: WITHHELD } : m));
  const readable = reach?.reason === null;
  const offered: DeskCodeTool[] = stepsLeft && readable ? [...new Set(body.code?.tools ?? [])] : [];
  const found = (body.code?.found ?? [])
    .filter(f => readable && f.text.trim() && open(f.marks))
    .map(f => `### ${f.label}\n${f.text.trim()}`)
    .join("\n\n");
  const code: DeskChatCode =
    offered.length || (readable && rounds(messages) > 0)
      ? { mode: "tools", tools: offered, repos: reach?.repositories ?? [], ...(found ? { found } : {}) }
      : found
        ? { mode: "found", found }
        : { mode: "none", why: reach?.message };
  return { messages: shown, offered, code };
}

/**
 * POST /api/desk/chat `{ panes, messages, code? }`: the answer to the
 * conversation's last question (or tool result) as server-sent events: `context` (the
 * issues read), `delta` (each piece written) and now and then `draft` (the answer so far
 * as a document), then `done` (the whole answer, also as a document to draw), or
 * `tool_calls` (what the model wants read: the page has it read and asks again), or
 * `error`. The model off: a single `off` event, never an error. The client gone, the
 * request to the model is aborted.
 *
 * POST /api/desk/chat/reach `{ panes }`: the projects of the issues shown, the repositories
 * open to the person (or why none), and whether the model is on and can call tools.
 */
export function registerDeskChatRoutes(app: Hono<{ Bindings: HttpBindings }>) {
  app.post(DESK_CHAT_REACH_PATH, async c => {
    const who = await restUser(c.req.raw);
    if (!("user" in who)) return c.json({ error: who.error }, who.status);
    const parsed = z.object({ panes: z.array(z.union([deskPaneSchema, emptySlotSchema])).max(20) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: t("server.deskChat.invalid") }, 400);
    // Without useAi the chat isn't the account's: refused (the page shows no chat). Any other refusal: the model off.
    const ai = await aiFor(who.user, "deskChat");
    if (!ai.ok && ai.refusal === "forbidden") return c.json({ error: t("server.auth.notAllowed") }, 403);
    c.header("Cache-Control", "no-store");
    return c.json(await deskChatReach(who.user, ai, parsed.data.panes));
  });

  app.post(DESK_CHAT_PATH, async c => {
    const who = await restUser(c.req.raw);
    if (!("user" in who)) return c.json({ error: who.error }, who.status);
    if (isShuttingDown()) return c.json({ error: t("server.issues.shuttingDown") }, 503);
    const user = who.user;
    const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: t("server.deskChat.invalid") }, 400);
    const body = parsed.data;
    const messages = keptMessages(ownRounds(body.messages));
    const current = currentQuestion(messages);
    // A round only when this server asked for its tools; else it is counted as a question.
    const isRound = currentQuestion(body.messages).some(m => m.role === "tool") && takeRound(user.id);
    const wait = (isRound ? roundLimiter : limiter).hit(String(user.id));
    if (wait > 0) return c.json({ error: t("server.deskChat.tooMany", { count: wait }) }, 429);
    c.header("Cache-Control", "no-store");
    c.header("X-Accel-Buffering", "no");
    const ai = await aiFor(user, "deskChat");
    if (!ai.ok && ai.refusal === "forbidden") return c.json({ error: t("server.auth.notAllowed") }, 403);
    if (!ai.ok) return streamSSE(c, stream => stream.writeSSE({ event: "off", data: JSON.stringify({ message: refusalText(ai.refusal) }) }));
    const provider = ai.provider;
    let context: Awaited<ReturnType<typeof deskChatContext>>;
    try {
      context = await roundContext(user, body, new URL(c.req.url).origin, !isRound);
    } catch (e) {
      if (e instanceof TRPCError && e.code === "NOT_FOUND") return c.json({ error: e.message }, 404);
      throw e;
    }
    const stepsLeft = rounds(current) < DESK_CHAT_ROUNDS;
    const locale = currentLocale();
    const question = current[0]?.role === "user" ? current[0].content : "";
    // Counted with no wait in between: two requests can't both take the last place.
    if ((streams.get(user.id) ?? 0) >= STREAMS_PER_USER) return c.json({ error: t("server.deskChat.tooMany", { count: 5 }) }, 429);
    streams.set(user.id, (streams.get(user.id) ?? 0) + 1);
    let counted = true;
    // Once: the answer done, or the client gone (whichever comes first).
    const ended = () => {
      if (!counted) return;
      counted = false;
      const left = (streams.get(user.id) ?? 1) - 1;
      if (left > 0) streams.set(user.id, left);
      else streams.delete(user.id);
    };
    const answerStream = async (stream: SSEStreamingApi) => {
      const upstream = new AbortController();
      stream.onAbort(() => upstream.abort());
      await stream.writeSSE({ event: "context", data: JSON.stringify({ issues: context.issues }) });
      let answer = "";
      let drawnAt = 0;
      const calls: DeskChatToolCall[] = [];
      try {
        const now = await codeNow(user, body, messages, stepsLeft);
        const { offered, code } = now;
        const prompt: AiWireMessage[] = [
          { role: "system", content: deskChatSystem(context.markdown, context.issues.map(i => i.key), code, locale) },
          ...now.messages.map(toOllama),
          ...(stepsLeft ? [] : [{ role: "system" as const, content: NO_STEPS_LEFT }]),
          { role: "system", content: languageReminder(locale) },
        ];
        const pieces = provider.streamChat(prompt, {
          signal: upstream.signal,
          numCtx: code.mode === "none" ? NUM_CTX : NUM_CTX_CODE,
          numPredict: 2_000,
          tools: offered.length ? deskChatTools(offered) : undefined,
          simulated: simulatedCode(context.issues, currentQuestion(now.messages), code) ?? simulatedAnswer(context.issues, question),
        });
        // Only the tools offered, a few a round: anything else the model invents is dropped.
        const take = (asked: readonly AiToolCall[]) => {
          for (const call of asked) {
            const name = offered.find(n => n === call.name);
            if (name && calls.length < CALLS_PER_ROUND && JSON.stringify(call.arguments).length <= CALL_CHARS) calls.push({ name, arguments: call.arguments });
          }
        };
        // With tools offered, an answer that opens like JSON may be a call written as text
        // (toolCallsInText): it is held back until the end instead of shown as it comes.
        let held = false;
        for await (const piece of pieces) {
          if (stream.aborted) break;
          if ("toolCalls" in piece) {
            take(piece.toolCalls);
            continue;
          }
          const first = !answer.trim();
          answer += piece.text;
          if (first && offered.length && /^\s*([{[`<])/.test(answer)) held = true;
          if (held || !answer.trim()) continue;
          await stream.writeSSE({ event: "delta", data: JSON.stringify({ text: first ? answer : piece.text }) });
          if (Date.now() - drawnAt >= DRAFT_MS) {
            drawnAt = Date.now();
            await stream.writeSSE({ event: "draft", data: JSON.stringify({ doc: fromMarkdown(answer, "gfm") }) });
          }
        }
        if (stream.aborted || upstream.signal.aborted) return;
        answer = withoutThinking(answer);
        // A call written as text, alone or after a few words of plan (shown so far: the page
        // clears it when the calls come).
        const written = calls.length ? null : toolCallsInText(answer, offered);
        if (written) take(written);
        else if (held) await stream.writeSSE({ event: "delta", data: JSON.stringify({ text: answer }) });
        if (calls.length) {
          oweRound(user.id);
          await stream.writeSSE({ event: "tool_calls", data: JSON.stringify({ calls }) });
          return;
        }
        if (!answer.trim()) throw new AiError("bad", "an empty answer");
        await stream.writeSSE({ event: "done", data: JSON.stringify({ markdown: answer, doc: fromMarkdown(answer, "gfm") }) });
      } catch (e) {
        if (stream.aborted) return;
        await stream.writeSSE({ event: "error", data: JSON.stringify({ message: failure(e) }) });
      } finally {
        upstream.abort();
      }
    };
    return streamSSE(c, stream => {
      stream.onAbort(ended);
      // The model may think for minutes before its first word: a proxy would close the silence.
      const quiet = keepAlive(stream);
      return answerStream(stream).finally(() => {
        quiet();
        ended();
      });
    });
  });
}
