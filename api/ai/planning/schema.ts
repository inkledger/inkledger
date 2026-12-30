// The shape of a stored plan (contracts/aiPlanning.ts PlanningResult): what is read back is checked
// against it. The reader drops a chat turn's stored reply (not part of the plan).
import { z } from "zod";
import type { PlanningResult } from "@contracts/aiPlanning";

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
