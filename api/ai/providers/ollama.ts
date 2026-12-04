// The local model provider (docs/work/ideas/triage.md R-2.8, D-2.4; docs/work/ai-layer.md):
// Ollama at OLLAMA_URL, an address the admin chose, never one a user typed.
// Plain fetch (R-0.3): the egress guard refuses private addresses, and this one
// is meant to be on this machine or its network. Callers reach it through the
// registry (api/ai/registry.ts), never directly.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { env } from "../../lib/env";
import { isPrivateAddress } from "../../lib/security";
import { checkedAnswer } from "../structured";
import type { OllamaConfig } from "../settings";
import { AiError, type AiMessage, type AiProvider, type AiToolCall, type AiToolDef, type AiWireMessage, type ChatOptions, type ChatPiece, type StreamOptions } from "../types";

export type OllamaMessage = AiMessage;
/** Ollama's failures are the layer's (kept under the old name for its readers). */
export { AiError as OllamaError };

/** Why the model isn't offered, or null when it is. */
export type OllamaRefusal = "unset" | "public" | "unresolved";

/** Where the model is and which ones answer (api/ai/settings.ts: the environment's, or an admin's over it). */
export type OllamaEndpoint = Pick<OllamaConfig, "url" | "model" | "chatModel">;

/** The environment's endpoint, read now (tests change env while running). */
const envEndpoint = (): OllamaEndpoint => ({ url: env.ollamaUrl, model: env.ollamaModel, chatModel: env.ollamaChatModel });

const isLoopback = (ip: string) => {
  const lower = ip.toLowerCase().replace(/^::ffff:/, "");
  return lower === "::1" || (isIP(lower) === 4 && lower.startsWith("127."));
};

/** Loopback or private (RFC 1918, CGNAT/tailnet, ULA), for every address the host resolves to. */
async function isLocal(host: string, resolve: (h: string) => Promise<string[]>): Promise<boolean | null> {
  const bare = host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = isIP(bare) ? [bare] : await resolve(bare);
  } catch {
    return null;
  }
  return addresses.length > 0 && addresses.every((a) => isLoopback(a) || isPrivateAddress(a));
}

const defaultResolve = async (h: string) => (await lookup(h, { all: true })).map((r) => r.address);

/** Whether suggestions can be offered with these settings (checked at boot and on demand). */
export async function ollamaRefusal(
  o: { url: string | null; allowPublic: boolean; simulator: string | null } = { url: env.ollamaUrl, allowPublic: env.ollamaAllowPublic, simulator: env.ollamaSimulator },
  resolve = defaultResolve,
): Promise<OllamaRefusal | null> {
  if (o.simulator) return null;
  if (!o.url) return "unset";
  if (o.allowPublic) return null;
  const local = await isLocal(new URL(o.url).hostname, resolve);
  return local === null ? "unresolved" : local ? null : "public";
}

/**
 * One answer shaped by `schema` (sent as Ollama's `format`), validated before
 * it is returned; an invalid one is an error, never retried (D-2.4).
 */
export async function chat<T>(schema: z.ZodType<T>, messages: AiMessage[], o: ChatOptions = {}, at: OllamaEndpoint = envEndpoint()): Promise<T> {
  if (!at.url) throw new AiError("unreachable", "OLLAMA_URL is not set");
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 90_000);
  let res: Response;
  try {
    res = await fetch(`${at.url}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: at.model,
        messages,
        format: z.toJSONSchema(schema),
        stream: false,
        think: false,
        keep_alive: "5m",
        options: { temperature: 0.2, ...(o.numCtx ? { num_ctx: o.numCtx } : {}), ...(o.numPredict ? { num_predict: o.numPredict } : {}) },
      }),
      redirect: "error",
      signal: o.signal ? AbortSignal.any([timeout, o.signal]) : timeout,
    });
  } catch (e) {
    if (timeout.aborted) throw new AiError("slow", "the model took too long");
    throw new AiError("unreachable", String(e));
  }
  if (!res.ok) throw new AiError("unreachable", `Ollama answered ${res.status}`);
  const body = (await res.json().catch(() => null)) as { message?: { content?: unknown } } | null;
  const content = typeof body?.message?.content === "string" ? body.message.content : "";
  return checkedAnswer(schema, content);
}

/** A tool the model asked for, as Ollama streams it (arguments an object, or JSON text). */
export type OllamaToolCall = AiToolCall;
/** A message of a conversation that may hold tool rounds (the Desk's chat, batch 4d). */
export type OllamaWireMessage = AiWireMessage;
/** A tool offered to the model (Ollama's `tools`, OpenAI's function shape). */
export type OllamaToolDef = AiToolDef;
export type { ChatPiece };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The tool calls a line carries (`message.tool_calls`), arguments read whether object or text. */
function toolCallsOf(value: unknown): OllamaToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const fn = isRecord(item) && isRecord(item.function) ? item.function : null;
    if (!fn || typeof fn.name !== "string") return [];
    let args: unknown = fn.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    return [{ name: fn.name, arguments: isRecord(args) ? args : {} }];
  });
}

/**
 * An answer without the model's thinking, which some models write even when told not to
 * (qwen3): `<think>…</think>` blocks, what comes before a lone `</think>`, and an
 * unfinished `<think>` (still thinking: nothing yet).
 */
export function withoutThinking(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const close = out.lastIndexOf("</think>");
  if (close >= 0) out = out.slice(close + "</think>".length);
  const open = out.indexOf("<think>");
  if (open >= 0) out = out.slice(0, open);
  return text === out ? text : out.trim();
}

/** Calls to tools offered, when the whole of `body` is one call, an array of them, or several on their own lines. */
function callsOf(body: string, offered: readonly string[]): OllamaToolCall[] | null {
  const text = body
    .trim()
    .replace(/^```(?:json)?\s*|\s*```$/g, "")
    .replace(/<\/?tool_call>/g, "\n")
    .trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  let items: unknown[];
  try {
    const whole: unknown = JSON.parse(text);
    items = Array.isArray(whole) ? whole : [whole];
  } catch {
    try {
      items = text.split(/\n\s*(?=[{[])/).flatMap(part => JSON.parse(part) as unknown);
    } catch {
      return null;
    }
  }
  const calls = items.map(item =>
    isRecord(item) && typeof item.name === "string" && offered.includes(item.name) ? toolCallsOf([{ function: { name: item.name, arguments: item.arguments ?? item.parameters ?? {} } }])[0] : undefined,
  );
  return calls.length && calls.every(c => c !== undefined) ? (calls) : null;
}

/**
 * The tool calls a model wrote as text instead of `tool_calls`, as some templates make it
 * do (qwen2.5-coder): one JSON call `{"name", "arguments"}` (or "parameters"), several on
 * their own lines or an array, bare, in a ```json fence or in <tool_call> tags; the whole
 * answer, or its end after a few words of plan. Only calls to tools offered; anything else
 * (prose, a call followed by more prose, a tool not offered, other JSON) is null: an answer.
 */
export function toolCallsInText(text: string, offered: readonly string[]): OllamaToolCall[] | null {
  if (!offered.length || text.length > 20_000) return null;
  // Where a call may begin: the start, or a line that opens a fence, a tag or JSON.
  for (const m of text.matchAll(/(^|\n)[ \t]*(?=```|<tool_call>|[{[])/g)) {
    const calls = callsOf(text.slice(m.index + m[1].length), offered);
    if (calls) return calls;
  }
  return null;
}

/**
 * The pieces of a streamed /api/chat answer (NDJSON: one object a line, the last one
 * `done`): its text, and the tool calls when the model asks for tools. Lines and
 * characters may be split anywhere across chunks. An `error` line, a line that isn't
 * JSON or an end before `done` is an error.
 */
export async function* readOllamaPieces(body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<ChatPiece> {
  const decoder = new TextDecoder();
  let pending = "";
  const parse = (line: string): { pieces: ChatPiece[]; done: boolean } => {
    let value: { message?: { content?: unknown; tool_calls?: unknown }; done?: unknown; error?: unknown };
    try {
      value = JSON.parse(line) as typeof value;
    } catch {
      throw new AiError("bad", "a line of the answer is not JSON");
    }
    if (typeof value.error === "string") throw new AiError("unreachable", value.error);
    const content = typeof value.message?.content === "string" ? value.message.content : "";
    const calls = toolCallsOf(value.message?.tool_calls);
    const pieces: ChatPiece[] = [...(content ? [{ text: content }] : []), ...(calls.length ? [{ toolCalls: calls }] : [])];
    return { pieces, done: value.done === true };
  };
  for await (const chunk of "getReader" in body ? chunksOf(body) : body) {
    pending += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, at).trim();
      pending = pending.slice(at + 1);
      if (!line) continue;
      const { pieces, done } = parse(line);
      yield* pieces;
      if (done) return;
    }
  }
  const last = (pending + decoder.decode()).trim();
  if (last) {
    const { pieces, done } = parse(last);
    yield* pieces;
    if (done) return;
  }
  throw new AiError("unreachable", "the answer ended before the end");
}

/** The text of a streamed /api/chat answer, piece by piece (tool calls left out). */
export async function* readOllamaStream(body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<string> {
  for await (const piece of readOllamaPieces(body)) if ("text" in piece) yield piece.text;
}

/** A web stream's chunks; leaving early cancels it (the request to Ollama ends). */
async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * An answer to a conversation, streamed as the model writes it (the Desk's chat, with
 * OLLAMA_CHAT_MODEL): text pieces, or the tools it wants run. `timeoutMs` bounds the
 * whole answer; `signal` stops it (the client went away).
 */
export async function* streamChatPieces(messages: AiWireMessage[], o: StreamOptions = {}, at: OllamaEndpoint = envEndpoint()): AsyncGenerator<ChatPiece> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 180_000);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  if (!at.url) throw new AiError("unreachable", "OLLAMA_URL is not set");
  let res: Response;
  try {
    res = await fetch(`${at.url}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: at.chatModel,
        messages,
        ...(o.tools?.length ? { tools: o.tools } : {}),
        stream: true,
        think: false,
        keep_alive: "5m",
        options: { temperature: 0.3, ...(o.numCtx ? { num_ctx: o.numCtx } : {}), ...(o.numPredict ? { num_predict: o.numPredict } : {}) },
      }),
      redirect: "error",
      signal,
    });
  } catch (e) {
    if (timeout.aborted) throw new AiError("slow", "the model took too long");
    throw new AiError("unreachable", String(e));
  }
  if (!res.ok || !res.body) throw new AiError("unreachable", `Ollama answered ${res.status}`);
  try {
    yield* readOllamaPieces(res.body);
  } catch (e) {
    if (timeout.aborted) throw new AiError("slow", "the model took too long");
    if (signal.aborted) return;
    throw e instanceof AiError ? e : new AiError("unreachable", String(e));
  }
}

/** Whether a model can call tools, by model and address: asked once in a while, not each question. */
const toolSupport = new Map<string, { tools: boolean; until: number }>();
const KNOWN_MS = 10 * 60_000;
const UNKNOWN_MS = 30_000;

/**
 * Whether the chat model (OLLAMA_CHAT_MODEL) can call tools: Ollama's /api/show lists
 * `tools` among its capabilities. Unreachable or unknown: no (the chat then sends
 * extracts instead), asked again a little later.
 */
export async function chatModelTools(at: OllamaEndpoint = envEndpoint()): Promise<boolean> {
  if (!at.url) return false;
  const key = `${at.url} ${at.chatModel}`;
  const known = toolSupport.get(key);
  if (known && known.until > Date.now()) return known.tools;
  let tools = false;
  let ok = false;
  try {
    const res = await fetch(`${at.url}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: at.chatModel }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    const body = (res.ok ? await res.json().catch(() => null) : null) as { capabilities?: unknown } | null;
    ok = body !== null;
    tools = Array.isArray(body?.capabilities) && body.capabilities.includes("tools");
  } catch {
    // Unreachable now: no tools, asked again soon.
  }
  toolSupport.set(key, { tools, until: Date.now() + (ok ? KNOWN_MS : UNKNOWN_MS) });
  return tools;
}

/** Ollama as a provider of the AI layer at `at`: its model for structured answers, its chat model for the chat. */
export function ollamaProviderFor(at: OllamaEndpoint): AiProvider {
  return {
    id: "ollama",
    model: at.model,
    chat: (schema, messages, o) => chat(schema, messages, o, at),
    streamChat: (messages, o) => streamChatPieces(messages, o, at),
    tools: () => chatModelTools(at),
  };
}
