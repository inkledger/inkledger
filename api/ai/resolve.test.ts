// resolveAi, exhaustively (docs/work/ai-layer.md §1): every feature × permission × policy
// (every set of pay modes granted, the feature allowed or not) × server state. The order of
// refusals, the simulator, a person's own key, the local model, issue planning by key (with a
// runner) or on the person's own desktop, and never the organisation's key for a feature that isn't issue planning or the chat agent.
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

/** Every server state that matters: off (one is enough), or on with each provider on or off, the local model refused or not, a runner or not, the simulator or not. */
const states: AiState[] = [
  { enabled: false, ollama: { enabled: true, refusal: null }, claude: { enabled: true }, runner: true, simulator: false },
  ...[true, false].flatMap((ollamaOn) =>
    [null, "public" as const, "unset" as const].flatMap((refusal) =>
      [true, false].flatMap((claudeOn) => [true, false].flatMap((runner) => [true, false].map((simulator) => ({ enabled: true, ollama: { enabled: ollamaOn, refusal }, claude: { enabled: claudeOn }, runner, simulator })))),
    ),
  ),
];

/** Every person: without the permission, or with it and each of a desktop seen, a key of their own, an organisation key. */
const people = (policy: AiPolicy | null): AiPerson[] => [
  { useAi: false, policy, desktopSeen: false, personalKey: false, orgKey: false },
  ...[true, false].flatMap((desktopSeen) => [true, false].flatMap((personalKey) => [true, false].map((orgKey) => ({ useAi: true, policy, desktopSeen, personalKey, orgKey })))),
];

/** A person with the permission, nothing else unless said. */
const who = (policy: AiPolicy | null, more: Partial<AiPerson> = {}): AiPerson => ({ useAi: true, policy, desktopSeen: false, personalKey: false, orgKey: false, ...more });
/** The server on, the local model on, Claude off, no runner, unless said. */
const on = (more: Partial<AiState> = {}): AiState => ({ enabled: true, ollama: { enabled: true, refusal: null }, claude: { enabled: false }, runner: false, simulator: false, ...more });

/** The expected answer, written as the plan's table (§1), independently of resolveAi. */
function expected(feature: AiFeature, person: AiPerson, s: AiState): string {
  const local = NON_PLANNING.includes(feature);
  if (!s.enabled) return "off";
  if (local && !s.ollama.enabled && !s.claude.enabled) return "off";
  if (!person.useAi) return "forbidden";
  const p = person.policy;
  const f = p?.features[feature];
  const granted = p && f?.allowed ? f.modes.filter((m) => p.modes.includes(m) && (PAY_MODES_FOR[feature] as readonly string[]).includes(m)) : [];
  if (granted.length === 0) return "notAllowed";
  if (s.simulator) return "ok:simulator";
  const has = (m: PolicyPayMode) => granted.includes(m);
  if (!local) {
    // Issue planning: a key (own first) only with Claude on and a runner; then the person's own Claude Code once their desktop was seen.
    const api = s.claude.enabled && s.runner;
    if (api && has("personal") && person.personalKey) return "ok:personal";
    if (api && has("org") && person.orgKey) return "ok:org";
    if (has("localClaude")) return person.desktopSeen ? "ok:localClaude" : "noDesktop";
    const keyed = (has("personal") && person.personalKey) || (has("org") && person.orgKey);
    if (!keyed) return "noCredential";
    return s.claude.enabled ? "noProvider" : "off";
  }
  // Everything else: the person's own key with Claude on, then the local model; never the organisation's key.
  if (has("personal") && s.claude.enabled && person.personalKey) return "ok:personal";
  if (has("localModel") && s.ollama.enabled) return s.ollama.refusal === null ? "ok:localModel" : "noProvider";
  if (has("personal") && s.claude.enabled) return "noCredential";
  return "off";
}

const PROVIDER_OF: Record<string, string> = { simulator: "simulator", localModel: "ollama", localClaude: "claudeCode", personal: "claude", org: "claude" };

describe("resolveAi", () => {
  it("every feature × permission × policy × state answers as the plan's table, and never with the organisation's key outside planning", () => {
    let cases = 0;
    const mismatches: string[] = [];
    const wrong: string[] = [];
    for (const feature of AI_FEATURES) {
      const policies: (AiPolicy | null)[] = [null, ...subsets.flatMap((modes) => subsets.flatMap((fm) => [true, false].map((allowed) => policyFor(feature, modes, allowed, fm))))];
      for (const policy of policies) {
        for (const person of people(policy)) {
          for (const s of states) {
            cases++;
            const r = resolveAi(feature, person, s);
            const got = r.ok ? `ok:${r.payMode}` : r.refusal;
            const say = () => `${feature} ${JSON.stringify({ ...person, policy: policy ? "…" : null })} ${JSON.stringify(s)}: ${got}`;
            if (got !== expected(feature, person, s)) mismatches.push(say());
            if (!r.ok) continue;
            // The organisation's key only for issue planning and the chat agent (D1); the provider always the pay mode's own.
            if (r.payMode === "org" && feature !== "planning" && feature !== "chatAgent") wrong.push(`org outside planning: ${say()}`);
            if (r.provider !== PROVIDER_OF[r.payMode]) wrong.push(`provider: ${say()}`);
            // Whatever runs, the person may use it: the permission and the policy.
            if (!featureGranted(person, feature)) wrong.push(`not granted: ${say()}`);
          }
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(cases).toBeGreaterThan(1_000_000);
  });

  it("the organisation's key granted for a note (a row edited by hand): never chosen, and alone it is not allowed", () => {
    const state = on();
    for (const feature of NON_PLANNING) {
      const onlyOrg = policyFor(feature, ["org"], true, ["org"]);
      expect(grantedModes(onlyOrg, feature)).toEqual([]);
      expect(resolveAi(feature, who(onlyOrg, { desktopSeen: true }), state)).toEqual({ ok: false, refusal: "notAllowed" });
      const orgAndLocal = policyFor(feature, ["org", "localModel"], true, ["org", "localModel"]);
      expect(resolveAi(feature, who(orgAndLocal, { desktopSeen: true }), state)).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
    }
    // Planning and the chat agent may be paid by the organisation (D1): granted, run as issue planning is (a key, Claude on and a runner).
    expect(grantedModes(policyFor("planning", ["org"], true, ["org"]), "planning")).toEqual(["org"]);
    expect(resolveAi("planning", who(policyFor("planning", ["org"], true, ["org"]), { desktopSeen: true }), state)).toEqual({ ok: false, refusal: "noCredential" });
    const chatOrg = policyFor("chatAgent", ["org"], true, ["org"]);
    expect(resolveAi("chatAgent", who(chatOrg, { desktopSeen: true }), on({ simulator: true }))).toEqual({ ok: true, payMode: "simulator", provider: "simulator" });
    expect(resolveAi("chatAgent", who(chatOrg, { orgKey: true }), on({ claude: { enabled: true }, runner: true }))).toEqual({ ok: true, payMode: "org", provider: "claude" });
    expect(resolveAi("chatAgent", who(chatOrg, { orgKey: true }), on({ claude: { enabled: true } }))).toEqual({ ok: false, refusal: "noProvider" });
  });

  it("an organisation key assigned, Claude on, a runner there: still never for a note, an idea, the planner or the Desk's chat", () => {
    const state = on({ claude: { enabled: true }, runner: true });
    for (const feature of NON_PLANNING) {
      const all = policyFor(feature, ["org", "personal", "localModel"], true, ["org", "personal", "localModel"]);
      expect(resolveAi(feature, who(all, { orgKey: true }), state)).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
      expect(resolveAi(feature, who(all, { orgKey: true }), on({ ollama: { enabled: false, refusal: null }, claude: { enabled: true }, runner: true }))).toEqual({ ok: false, refusal: "noCredential" });
    }
  });

  it("a person's own key sends every local feature to Claude, before the local model; without the key, the local model still serves", () => {
    const state = on({ claude: { enabled: true } });
    for (const feature of NON_PLANNING) {
      const both = policyFor(feature, ["personal", "localModel"], true, ["personal", "localModel"]);
      expect(resolveAi(feature, who(both, { personalKey: true }), state)).toEqual({ ok: true, payMode: "personal", provider: "claude" });
      expect(resolveAi(feature, who(both), state)).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
      // Claude turned off by the administrator: the key waits, the local model serves.
      expect(resolveAi(feature, who(both, { personalKey: true }), on())).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
      // Only the key allowed, none set: what is missing is the key; Claude off: off.
      const own = policyFor(feature, ["personal"], true, ["personal"]);
      expect(resolveAi(feature, who(own), state)).toEqual({ ok: false, refusal: "noCredential" });
      expect(resolveAi(feature, who(own, { personalKey: true }), on())).toEqual({ ok: false, refusal: "off" });
    }
  });

  it("issue planning: the person's key, then the organisation's, then their desktop; a key with no runner is skipped, never refused", () => {
    const every = policyFor("planning", ["personal", "org", "localClaude"], true, ["personal", "org", "localClaude"]);
    const keys = { personalKey: true, orgKey: true, desktopSeen: true };
    expect(resolveAi("planning", who(every, keys), on({ claude: { enabled: true }, runner: true }))).toEqual({ ok: true, payMode: "personal", provider: "claude" });
    expect(resolveAi("planning", who(every, { ...keys, personalKey: false }), on({ claude: { enabled: true }, runner: true }))).toEqual({ ok: true, payMode: "org", provider: "claude" });
    // No runner (before batch 6), or Claude off: the desktop still serves.
    expect(resolveAi("planning", who(every, keys), on({ claude: { enabled: true } }))).toEqual({ ok: true, payMode: "localClaude", provider: "claudeCode" });
    expect(resolveAi("planning", who(every, keys), on({ runner: true }))).toEqual({ ok: true, payMode: "localClaude", provider: "claudeCode" });
    // Only the organisation's way: no runner is noProvider, Claude off is off, no key assigned is noCredential.
    const org = policyFor("planning", ["org"], true, ["org"]);
    expect(resolveAi("planning", who(org, { orgKey: true }), on({ claude: { enabled: true } }))).toEqual({ ok: false, refusal: "noProvider" });
    expect(resolveAi("planning", who(org, { orgKey: true }), on())).toEqual({ ok: false, refusal: "off" });
    expect(resolveAi("planning", who(org), on({ claude: { enabled: true }, runner: true }))).toEqual({ ok: false, refusal: "noCredential" });
  });

  it("the owner's default: every local feature, issue planning on their own desktop (D2), the chat agent off", () => {
    const state = on();
    for (const f of NON_PLANNING) expect(resolveAi(f, who(OWNER_POLICY, { desktopSeen: false }), state)).toMatchObject({ ok: true, payMode: "localModel" });
    expect(resolveAi("planning", who(OWNER_POLICY, { desktopSeen: false }), state)).toEqual({ ok: false, refusal: "noDesktop" });
    expect(resolveAi("planning", who(OWNER_POLICY, { desktopSeen: true }), state)).toEqual({ ok: true, payMode: "localClaude", provider: "claudeCode" });
    expect(resolveAi("chatAgent", who(OWNER_POLICY, { desktopSeen: true }), state)).toEqual({ ok: false, refusal: "notAllowed" });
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
