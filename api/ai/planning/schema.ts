// The plan's shape on the server (contracts/aiPlanning.ts PlanningResult): checked whatever wrote
// it (a provider's structured answer, a desktop's Claude Code, the runner), and given to models
// as a JSON schema. A change here bumps PLAYBOOK_VERSION (schema.test.ts snapshots both).
import { z } from "zod";
import type { PlanningResult } from "@contracts/aiPlanning";

/** Bumped whenever the playbook or the result's shape changes: a stored plan says which it followed. */
export const PLAYBOOK_VERSION = 1;

const line = z.string().trim().min(1).max(2_000);
const short = z.string().trim().min(1).max(300);
const path = z.string().trim().min(1).max(500);
const likelihood = z.enum(["low", "medium", "high"]);

export const planningResultSchema = z.strictObject({
  summary: z.string().trim().min(1).max(4_000),
  feasibility: z.strictObject({ verdict: z.enum(["feasible", "risky", "blocked"]), why: line }),
  limits: z.array(line).max(20),
  regressions: z.array(z.strictObject({ area: short, risk: line, likelihood, mitigation: line })).max(20),
  steps: z.array(z.strictObject({ title: line, files: z.array(path).max(40) })).max(30),
  testsToAdd: z.array(line).max(30),
  openQuestions: z.array(line).max(20),
  filesRead: z.array(path).max(500),
  confidence: likelihood,
}) satisfies z.ZodType<PlanningResult>;

/** The schema as a model is given it (structured output, Claude Code's --json-schema). */
export const planningJsonSchema = (): Record<string, unknown> => z.toJSONSchema(planningResultSchema, { target: "draft-7" });

/** The longest reply the AI posts in an issue's chat. */
export const CHAT_REPLY_MAX = 4_000;

/** A chat turn's answer (docs/work/ai-layer.md §8b): the plan, brought up to date, and the reply posted in the thread. */
export const chatTurnSchema = planningResultSchema.extend({ reply: z.string().trim().min(1).max(CHAT_REPLY_MAX) });
export type ChatTurnResult = z.infer<typeof chatTurnSchema>;

/** What a run's answer must match: a chat turn's carries a reply, every other run's is the plan alone. */
export const resultSchemaFor = (trigger: string): z.ZodType<PlanningResult & { reply?: string }> => (trigger === "chat" ? chatTurnSchema : planningResultSchema);
export const resultJsonSchemaFor = (trigger: string): Record<string, unknown> =>
  trigger === "chat" ? z.toJSONSchema(chatTurnSchema, { target: "draft-7" }) : planningJsonSchema();

/** The AI feature a run is: a chat turn is the chat agent's (its policy, its usage), any other run issue planning's. */
export const featureOf = (run: { trigger: string }): "planning" | "chatAgent" => (run.trigger === "chat" ? "chatAgent" : "planning");
