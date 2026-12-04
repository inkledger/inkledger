// Every structured answer a feature may ask of Claude goes as a schema the API takes: each is
// converted (the SDK's zod helper), sent to the strict simulator and read back, so a feature never
// fails on Claude only because of its schema.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { ideaSuggestionSchema } from "@contracts/ideas";
import { startClaudeSim, type ClaudeSim } from "../../testing/claudeSim";
import { env } from "../../lib/env";
import { modelMarkdown } from "../../routers/notes";
import { aiOutput, requestOutput } from "../../workspace/plannerService";
import { planningResultSchema } from "../planning/schema";
import { claudeProviderFor } from "./claude";

const KEY = "sk-ant-api03-schema-test-0000000000abcd";
let sim: ClaudeSim;
const saved = env.claudeApiUrl;
beforeAll(async () => {
  sim = await startClaudeSim({ keys: [KEY] });
  env.claudeApiUrl = sim.url;
  vi.stubGlobal("fetch", sim.fetch);
});
afterAll(async () => {
  env.claudeApiUrl = saved;
  vi.unstubAllGlobals();
  await sim.close();
});

const planning = {
  summary: "Add an export button.",
  feasibility: { verdict: "feasible", why: "The list already has the data." },
  limits: [],
  regressions: [{ area: "Lists", risk: "A slower first paint", likelihood: "low", mitigation: "Load it lazily" }],
  steps: [{ title: "Add the button", files: ["src/List.tsx"] }],
  testsToAdd: ["The export holds every row"],
  openQuestions: [],
  filesRead: ["src/List.tsx"],
  confidence: "medium",
};

const cases: [string, z.ZodType<unknown>, unknown][] = [
  ["note tidy, report, timeline", modelMarkdown, { markdown: "## Standup\n\nImport done" }],
  ["idea suggestions", ideaSuggestionSchema, { title: "Export", acceptance: ["CSV"], estimateMinutes: 60 }],
  ["layout planner: candidates", aiOutput, { candidateIds: ["candidate-1"] }],
  ["layout planner: a request", requestOutput, { status: "clarify", question: "Which panel?" }],
  ["issue planning", planningResultSchema, planning],
];

describe("each feature's schema, through Claude", () => {
  for (const [name, schema, answer] of cases) {
    it(name, async () => {
      const wrapped = name === "layout planner: a request";
      sim.next({ kind: "text", text: JSON.stringify(wrapped ? { answer } : answer) });
      const got = await claudeProviderFor({ key: KEY, model: "claude-opus-5-5", effort: "medium" }).chat(schema, [{ role: "user", content: "go" }]);
      expect(got).toMatchObject(answer as Record<string, unknown>);
      const req = sim.requests.at(-1);
      expect(req?.refused).toBeNull();
      // The root is always an object: a union goes wrapped as { answer }.
      expect(req?.body?.output_config).toMatchObject({ format: { type: "json_schema", schema: { type: "object" } } });
      if (wrapped) expect(req?.body?.output_config).toMatchObject({ format: { schema: { required: ["answer"] } } });
    });
  }
});
