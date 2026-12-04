// What every AI provider speaks (docs/work/ai-layer.md): the features that call a
// model, how a run is paid, why one is refused, and the provider contract. Provider
// neutral: Ollama (local) and the simulator today, Claude next.
import type { z } from "zod";

/** Everything in inkledger that calls a model. */
export type AiFeature = "tidy" | "summary" | "idea" | "planner" | "deskChat" | "planning" | "chatAgent";

/**
 * How a run is executed and paid: the organisation's key (issue planning only), the
 * user's own API key, the user's own Claude Code on their desktop, a local model, or
 * the simulator (tests).
 */
export type PayMode = "org" | "personal" | "localClaude" | "localModel" | "simulator";

/** Why a feature can't run now: one list for every surface. */
export type AiRefusal = "off" | "forbidden" | "notAllowed" | "noCredential" | "noProvider" | "noDesktop" | "noScope" | "optedOut" | "budget";

export type ProviderId = "ollama" | "simulator";

export type AiErrorKind = "bad" | "slow" | "unreachable" | "refused" | "auth" | "rateLimited" | "budget";

/** A model call that failed: its kind says it in words (askAi). */
export class AiError extends Error {
  readonly kind: AiErrorKind;
  constructor(kind: AiErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export type AiMessage = { role: "system" | "user"; content: string };

/** A tool the model asked for (arguments an object). */
export type AiToolCall = { name: string; arguments: Record<string, unknown> };
/** A message of a conversation that may hold tool rounds (the Desk's chat). */
export type AiWireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: { function: AiToolCall }[] }
  | { role: "tool"; content: string; tool_name: string };
/** A tool offered to the model (OpenAI's function shape). */
export type AiToolDef = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
/** A piece of a streamed answer: text, or the tools the model wants run. */
export type ChatPiece = { text: string } | { toolCalls: AiToolCall[] };

export type ChatOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Context window to ask for (tokens): the server default is small and cuts long inputs silently. */
  numCtx?: number;
  /** Most tokens to write back. */
  numPredict?: number;
  /** What the simulator answers for this call. */
  simulated?: unknown;
};

export type StreamOptions = Omit<ChatOptions, "simulated"> & {
  /** Tools the model may call; its answer may then be tool calls instead of text. */
  tools?: AiToolDef[];
  /** What the simulator answers: text word by word, or tool calls. */
  simulated?: string | AiToolCall[];
};

/** One provider: a structured answer, a streamed one, and whether it can call tools. */
export interface AiProvider {
  readonly id: ProviderId;
  /** The model a structured answer comes from, as shown to the user. */
  readonly model: string;
  /** One answer shaped by `schema`, validated before it is returned (never retried). */
  chat<T>(schema: z.ZodType<T>, messages: AiMessage[], o?: ChatOptions): Promise<T>;
  /** An answer to a conversation, as it is written. */
  streamChat(messages: AiWireMessage[], o?: StreamOptions): AsyncGenerator<ChatPiece>;
  /** Whether the chat model can call tools. */
  tools(): Promise<boolean>;
}
