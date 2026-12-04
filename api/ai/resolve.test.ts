// resolveAi, exhaustively (docs/work/ai-layer.md §1): every feature × permission × policy
// (every set of pay modes granted, the feature allowed or not) × server state. The order of
// refusals, the simulator, the local model, issue planning on the person's own desktop, and
// never the organisation's key for a feature that isn't issue planning or the chat agent.
// Policies read from rows and joined, too.
import { describe, expect, it } from "vitest";
import { AI_FEATURES, PAY_MODES_FOR, POLICY_PAY_MODES, perFeature, type AiFeature, type AiPolicy, type PolicyPayMode } from "@contracts/ai";
import { effectivePolicy, OWNER_POLICY, readPolicy, unionPolicies } from "./policy";
import { featureGranted, grantedModes, resolveAi, type AiPerson, type AiState } from "./resolve";

const NON_PLANNING: AiFeature[] = ["tidy", "summary", "idea", "planner", "deskChat"];

/** Every subset of the policy pay modes. */
const subsets: PolicyPayMode[][] = Array.from({ length: 1 << POLICY_PAY_MODES.length }, (_, mask) => POLICY_PAY_MODES.filter((_, i) => mask & (1 << i)));

/** A policy granting `modes` overall, and `featureModes` (allowed or not) to `feature` only; stored as it is, unchecked. */
function policyFor(feature: AiFeature, modes: PolicyPayMode[], allowed: boolean, featureModes: PolicyPayMode[]): AiPolicy {
  const features = perFeature((f) => (f === feature ? { allowed, modes: featureModes } : { allowed: false, modes: [] }));
  return { modes, features, planningTrigger: "manual", budgets: null };
}

const states: AiState[] = [true, false].flatMap((enabled) =>
  [true, false].flatMap((ollamaOn) => [null, "public" as const, "unset" as const].flatMap((refusal) => [true, false].map((simulator) => ({ enabled, ollama: { enabled: ollamaOn, refusal }, simulator })))),
);

/** The expected answer, written as the plan's table (§1), independently of resolveAi. */
function expected(feature: AiFeature, person: AiPerson, s: AiState): string {
  const local = NON_PLANNING.includes(feature);
  if (!s.enabled) return "off";
  if (local && !s.ollama.enabled) return "off";
  if (!person.useAi) return "forbidden";
  const p = person.policy;
  const f = p?.features[feature];
  const granted = p && f?.allowed ? f.modes.filter((m) => p.modes.includes(m) && (PAY_MODES_FOR[feature] as readonly string[]).includes(m)) : [];
  if (granted.length === 0) return "notAllowed";
  if (feature === "chatAgent") return "noProvider";
  if (s.simulator) return "ok:simulator";
  // Issue planning: a personal or the organisation's key only from batch 5; the person's own Claude Code once their desktop was seen.
  if (!local) return granted.includes("localClaude") ? (person.desktopSeen ? "ok:localClaude" : "noDesktop") : "noCredential";
  if (granted.includes("localModel")) return s.ollama.refusal === null ? "ok:localModel" : "noProvider";
  return "noCredential";
}

describe("resolveAi", () => {
  it("every feature × permission × policy × state answers as the plan's table, and never with the organisation's key outside planning", () => {
    let cases = 0;
    const mismatches: string[] = [];
    for (const feature of AI_FEATURES) {
      const policies: (AiPolicy | null)[] = [null, ...subsets.flatMap((modes) => subsets.flatMap((fm) => [true, false].map((allowed) => policyFor(feature, modes, allowed, fm))))];
      for (const [useAi, desktopSeen] of [[true, true], [true, false], [false, false]] as const) {
        for (const policy of policies) {
          for (const s of states) {
            cases++;
            const person = { useAi, policy, desktopSeen };
            const r = resolveAi(feature, person, s);
            const got = r.ok ? `ok:${r.payMode}` : r.refusal;
            if (got !== expected(feature, person, s)) mismatches.push(`${feature} ${JSON.stringify(person)} ${JSON.stringify(s)}: ${got}`);
            if (r.ok) {
              // Only the local model, the simulator or the person's own Claude Code (planning) in this batch: never a key.
              expect.soft(["localModel", "simulator", "localClaude"]).toContain(r.payMode);
              if (NON_PLANNING.includes(feature)) expect.soft(["localModel", "simulator"]).toContain(r.payMode);
              expect.soft(r.provider).toBe({ simulator: "simulator", localModel: "ollama", localClaude: "claudeCode" }[r.payMode as string]);
              // Whatever runs, the person may use it: the permission and the policy.
              expect.soft(featureGranted(person, feature)).toBe(true);
            }
          }
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(cases).toBeGreaterThan(150_000);
  });

  it("the organisation's key granted for a note (a row edited by hand): never chosen, and alone it is not allowed", () => {
    const state: AiState = { enabled: true, ollama: { enabled: true, refusal: null }, simulator: false };
    for (const feature of NON_PLANNING) {
      const onlyOrg = policyFor(feature, ["org"], true, ["org"]);
      expect(grantedModes(onlyOrg, feature)).toEqual([]);
      expect(resolveAi(feature, { useAi: true, policy: onlyOrg, desktopSeen: true }, state)).toEqual({ ok: false, refusal: "notAllowed" });
      const orgAndLocal = policyFor(feature, ["org", "localModel"], true, ["org", "localModel"]);
      expect(resolveAi(feature, { useAi: true, policy: orgAndLocal, desktopSeen: true }, state)).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
    }
    // Planning and the chat agent may be paid by the organisation (D1): granted, but no key before batch 5 (the chat agent: no provider before batch 9).
    expect(grantedModes(policyFor("planning", ["org"], true, ["org"]), "planning")).toEqual(["org"]);
    expect(resolveAi("planning", { useAi: true, policy: policyFor("planning", ["org"], true, ["org"]), desktopSeen: true }, state)).toEqual({ ok: false, refusal: "noCredential" });
    expect(resolveAi("chatAgent", { useAi: true, policy: policyFor("chatAgent", ["org"], true, ["org"]), desktopSeen: true }, { ...state, simulator: true })).toEqual({ ok: false, refusal: "noProvider" });
  });

  it("the owner's default: every local feature, issue planning on their own desktop (D2), the chat agent off", () => {
    const state: AiState = { enabled: true, ollama: { enabled: true, refusal: null }, simulator: false };
    for (const f of NON_PLANNING) expect(resolveAi(f, { useAi: true, policy: OWNER_POLICY, desktopSeen: false }, state)).toMatchObject({ ok: true, payMode: "localModel" });
    expect(resolveAi("planning", { useAi: true, policy: OWNER_POLICY, desktopSeen: false }, state)).toEqual({ ok: false, refusal: "noDesktop" });
    expect(resolveAi("planning", { useAi: true, policy: OWNER_POLICY, desktopSeen: true }, state)).toEqual({ ok: true, payMode: "localClaude", provider: "claudeCode" });
    expect(resolveAi("chatAgent", { useAi: true, policy: OWNER_POLICY, desktopSeen: true }, state)).toEqual({ ok: false, refusal: "notAllowed" });
  });
});

describe("policies read and joined", () => {
  const row = (modes: unknown, features: unknown, planningTrigger = "manual", budgets: string | null = null) => ({ modes: JSON.stringify(modes), features: JSON.stringify(features), planningTrigger, budgets });

  it("a stored row keeps only known modes within the table and the policy's own; anything unreadable is not allowed", () => {
    const p = readPolicy(row(["localModel", "org", "nonsense"], { tidy: { allowed: true, modes: ["org", "localModel", "personal"] }, idea: "garbage", planning: { allowed: true, modes: ["org"] } }, "auto", '{"runsPerDay":3}'));
    expect(p.modes).toEqual(["org", "localModel"]);
    expect(p.features.tidy).toEqual({ allowed: true, modes: ["localModel"] });
    expect(p.features.idea).toEqual({ allowed: false, modes: [] });
    expect(p.features.planning).toEqual({ allowed: true, modes: ["org"] });
    expect(p.features.chatAgent).toEqual({ allowed: false, modes: [] });
    expect(p.planningTrigger).toBe("auto");
    expect(p.budgets).toEqual({ runsPerDay: 3 });
    expect(readPolicy({ modes: "{", features: "[", planningTrigger: "x", budgets: "{" })).toMatchObject({ modes: [], planningTrigger: "manual", budgets: null });
  });

  it("roles join to whatever any allows; a person's own row wins; an owner without rows gets the owner's default", () => {
    const a = readPolicy(row(["localModel"], { tidy: { allowed: true, modes: ["localModel"] } }, "manual", '{"runsPerDay":3}'));
    const b = readPolicy(row(["localClaude"], { planning: { allowed: true, modes: ["localClaude"] } }, "auto", '{"runsPerDay":5,"unitsPerMonth":10}'));
    const joined = unionPolicies([a, b]);
    expect(joined?.modes).toEqual(["localClaude", "localModel"]);
    expect(joined?.features.tidy).toEqual({ allowed: true, modes: ["localModel"] });
    expect(joined?.features.planning).toEqual({ allowed: true, modes: ["localClaude"] });
    expect(joined?.planningTrigger).toBe("auto");
    expect(joined?.budgets).toEqual({ runsPerDay: 5, unitsPerMonth: 10 });
    expect(unionPolicies([])).toBeNull();
    expect(effectivePolicy({ own: a, roles: [b], owner: true })).toEqual({ policy: a, source: "user" });
    expect(effectivePolicy({ own: null, roles: [a, b], owner: false })).toEqual({ policy: joined, source: "roles" });
    expect(effectivePolicy({ own: null, roles: [], owner: true })).toEqual({ policy: OWNER_POLICY, source: "owner" });
    expect(effectivePolicy({ own: null, roles: [], owner: false })).toEqual({ policy: null, source: "none" });
  });
});
