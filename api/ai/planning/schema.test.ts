// The plan's shape and the playbook, held to a snapshot: a change to either fails here until
// PLAYBOOK_VERSION is bumped with it (a stored plan says which version it followed).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PLAYBOOK } from "../playbooks/issue-planning/playbook";
import { SIMULATED_PLAN } from "../providers/simulator";
import { chatTurnSchema, featureOf, planningJsonSchema, planningResultSchema, PLAYBOOK_VERSION, resultJsonSchemaFor, resultSchemaFor } from "./schema";

describe("the planning playbook and schema", () => {
  it("are what version ${PLAYBOOK_VERSION} says (bump it with any change)", () => {
    const schema = JSON.stringify(planningJsonSchema());
    expect({
      version: PLAYBOOK_VERSION,
      playbook: createHash("sha256").update(PLAYBOOK).digest("hex"),
      schema: createHash("sha256").update(schema).digest("hex"),
    }).toMatchSnapshot();
    // Small enough for a command line's --json-schema (local mode) and any provider's structured output.
    expect(schema.length).toBeLessThan(16_384);
  });

  it("the simulator's plan fits it; extra fields, an unknown verdict or an empty summary don't", () => {
    expect(planningResultSchema.parse(SIMULATED_PLAN)).toEqual(SIMULATED_PLAN);
    expect(planningResultSchema.safeParse({ ...SIMULATED_PLAN, extra: 1 }).success).toBe(false);
    expect(planningResultSchema.safeParse({ ...SIMULATED_PLAN, feasibility: { verdict: "maybe", why: "x" } }).success).toBe(false);
    expect(planningResultSchema.safeParse({ ...SIMULATED_PLAN, summary: "  " }).success).toBe(false);
  });

  it("a chat turn answers the plan and a reply; every other run the plan alone, as its feature's", () => {
    expect(chatTurnSchema.parse({ ...SIMULATED_PLAN, reply: " Yes. " })).toEqual({ ...SIMULATED_PLAN, reply: "Yes." });
    expect(chatTurnSchema.safeParse(SIMULATED_PLAN).success).toBe(false);
    expect(chatTurnSchema.safeParse({ ...SIMULATED_PLAN, reply: "x".repeat(4_001) }).success).toBe(false);
    expect(resultSchemaFor("chat")).toBe(chatTurnSchema);
    expect(resultSchemaFor("manual")).toBe(planningResultSchema);
    expect(resultSchemaFor("assigned").safeParse({ ...SIMULATED_PLAN, reply: "x" }).success).toBe(false);
    expect(Object.keys((resultJsonSchemaFor("chat") as { properties: object }).properties)).toContain("reply");
    expect(resultJsonSchemaFor("manual")).toEqual(planningJsonSchema());
    expect(JSON.stringify(resultJsonSchemaFor("chat")).length).toBeLessThan(16_384);
    expect([featureOf({ trigger: "chat" }), featureOf({ trigger: "manual" }), featureOf({ trigger: "assigned" })]).toEqual(["chatAgent", "planning", "planning"]);
  });
});
