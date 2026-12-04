// The simulator (OLLAMA_SIMULATOR / AI_SIMULATOR): fixed answers without a model, for
// tests and demos. "garbage" answers something unusable, "notools" a chat model that
// can't call tools; any other value a model that can.
import type { z } from "zod";
import { env } from "../../lib/env";
import { checkedAnswer } from "../structured";
import type { AiMessage, AiProvider, AiWireMessage, ChatOptions, ChatPiece, StreamOptions } from "../types";

/** A fixed answer for tests: the idea suggestion, valid against its schema. */
const SIMULATED = {
  title: "Estimate issues from my history",
  problem: "Show how long an issue will likely take, from similar closed issues.",
  acceptance: ["The issue page shows a range", "The range says how many issues it is based on"],
  outOfScope: ["Team estimates"],
  questions: ["Which statuses count as work?"],
  split: ["Range on the issue page", "Accuracy in Reports"],
  labels: ["estimates"],
  estimateMinutes: 240,
};

/** A fixed issue plan for tests and demos, valid against the planning schema (api/ai/planning/schema.ts). */
export const SIMULATED_PLAN = {
  summary: "Add a range estimate to the issue page, computed from similar closed issues.",
  feasibility: { verdict: "feasible", why: "The data exists; only a query and one panel are new." },
  limits: ["Projects with fewer than five closed issues get no range."],
  regressions: [{ area: "Issue page", risk: "An extra query slows the first paint.", likelihood: "low", mitigation: "Load the range lazily, after the issue." }],
  steps: [
    { title: "Query similar closed issues", files: ["api/queries/estimates.ts"] },
    { title: "Show the range on the issue page", files: ["src/components/issue/EstimateRange.tsx"] },
  ],
  testsToAdd: ["A project with no closed issues shows no range"],
  openQuestions: ["Which statuses count as work?"],
  filesRead: ["api/queries/issues.ts"],
  confidence: "medium",
} as const;

/** The simulator's pace: a piece every few ms, so Stop can be tried. */
const SIMULATED_PIECE_MS = 40;

async function chat<T>(schema: z.ZodType<T>, _messages: AiMessage[], o: ChatOptions = {}): Promise<T> {
  return checkedAnswer(schema, env.ollamaSimulator === "garbage" ? "{ not json" : JSON.stringify(o.simulated ?? SIMULATED));
}

async function* streamChat(_messages: AiWireMessage[], o: StreamOptions = {}): AsyncGenerator<ChatPiece> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 180_000);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  if (Array.isArray(o.simulated)) {
    await new Promise(resolve => setTimeout(resolve, SIMULATED_PIECE_MS));
    if (!signal.aborted) yield { toolCalls: o.simulated };
    return;
  }
  for (const piece of (o.simulated ?? "").match(/\S+\s*|\s+/g) ?? []) {
    await new Promise(resolve => setTimeout(resolve, SIMULATED_PIECE_MS));
    if (signal.aborted) return;
    yield { text: piece };
  }
}

export const simulatorProvider: AiProvider = {
  id: "simulator",
  model: "simulator",
  chat,
  streamChat,
  tools: async () => env.ollamaSimulator !== "notools",
};
