// resolveAi, exhaustively (docs/work/ai-layer.md §1): every feature × permission × policy
// (every set of pay modes granted, the feature allowed or not) × server state. The order of
// refusals, the simulator, a person's own key and the local model. Policies read from rows,
// joined and saved over too.
import { describe, expect, it } from "vitest";
import { AI_FEATURES, POLICY_PAY_MODES, perFeature, type AiFeature, type AiPolicy, type PolicyPayMode } from "@contracts/ai";
import { effectivePolicy, OWNER_POLICY, readPolicy, storePolicy, unionPolicies } from "./policy";
import { featureGranted, grantedModes, resolveAi, type AiPerson, type AiState } from "./resolve";

/** Every subset of the policy pay modes. */
const subsets: PolicyPayMode[][] = Array.from({ length: 1 << POLICY_PAY_MODES.length }, (_, mask) => POLICY_PAY_MODES.filter((_, i) => mask & (1 << i)));

/** A policy granting `modes` overall, and `featureModes` (allowed or not) to `feature` only; stored as it is, unchecked. */
function policyFor(feature: AiFeature, modes: PolicyPayMode[], allowed: boolean, featureModes: PolicyPayMode[]): AiPolicy {
  const features = perFeature((f) => (f === feature ? { allowed, modes: featureModes } : { allowed: false, modes: [] }));
  return { modes, features };
}

/** Every server state that matters: off (one is enough), or on with each provider on or off, the local model refused or not, the simulator or not. */
const states: AiState[] = [
  { enabled: false, ollama: { enabled: true, refusal: null }, claude: { enabled: true }, simulator: false },
  ...[true, false].flatMap((ollamaOn) =>
    [null, "public" as const, "unset" as const].flatMap((refusal) =>
      [true, false].flatMap((claudeOn) => [true, false].map((simulator) => ({ enabled: true, ollama: { enabled: ollamaOn, refusal }, claude: { enabled: claudeOn }, simulator }))),
    ),
  ),
];

/** Every person: without the permission, or with it and with or without a key of their own. */
const people = (policy: AiPolicy | null): AiPerson[] => [
  { useAi: false, policy, personalKey: false },
  { useAi: true, policy, personalKey: false },
  { useAi: true, policy, personalKey: true },
];

/** A person with the permission, nothing else unless said. */
const who = (policy: AiPolicy | null, more: Partial<AiPerson> = {}): AiPerson => ({ useAi: true, policy, personalKey: false, ...more });
/** The server on, the local model on, Claude off, unless said. */
const on = (more: Partial<AiState> = {}): AiState => ({ enabled: true, ollama: { enabled: true, refusal: null }, claude: { enabled: false }, simulator: false, ...more });

/** The expected answer, written as the plan's table (§1), independently of resolveAi. */
function expected(feature: AiFeature, person: AiPerson, s: AiState): string {
  if (!s.enabled || (!s.ollama.enabled && !s.claude.enabled)) return "off";
  if (!person.useAi) return "forbidden";
  const p = person.policy;
  const f = p?.features[feature];
  const granted = p && f?.allowed ? f.modes.filter((m) => p.modes.includes(m)) : [];
  if (granted.length === 0) return "notAllowed";
  if (s.simulator) return "ok:simulator";
  const has = (m: PolicyPayMode) => granted.includes(m);
  // The person's own key with Claude on, then the local model.
  if (has("personal") && s.claude.enabled && person.personalKey) return "ok:personal";
  if (has("localModel") && s.ollama.enabled) return s.ollama.refusal === null ? "ok:localModel" : "noProvider";
  if (has("personal") && s.claude.enabled) return "noCredential";
  return "off";
}

const PROVIDER_OF: Record<string, string> = { simulator: "simulator", localModel: "ollama", personal: "claude" };

describe("resolveAi", () => {
  it("every feature × permission × policy × state answers as the plan's table", () => {
    const mismatches: string[] = [];
    const wrong: string[] = [];
    for (const feature of AI_FEATURES) {
      const policies: (AiPolicy | null)[] = [null, ...subsets.flatMap((modes) => subsets.flatMap((fm) => [true, false].map((allowed) => policyFor(feature, modes, allowed, fm))))];
      for (const policy of policies) {
        for (const person of people(policy)) {
          for (const s of states) {
            const r = resolveAi(feature, person, s);
            const got = r.ok ? `ok:${r.payMode}` : r.refusal;
            const say = () => `${feature} ${JSON.stringify({ ...person, policy: policy ? "…" : null })} ${JSON.stringify(s)}: ${got}`;
            if (got !== expected(feature, person, s)) mismatches.push(say());
            if (!r.ok) continue;
            if (r.provider !== PROVIDER_OF[r.payMode]) wrong.push(`provider: ${say()}`);
            // Whatever runs, the person may use it: the permission and the policy.
            if (!featureGranted(person, feature)) wrong.push(`not granted: ${say()}`);
          }
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it("a person's own key sends every local feature to Claude, before the local model; without the key, the local model still serves", () => {
    const state = on({ claude: { enabled: true } });
    for (const feature of AI_FEATURES) {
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

  it("the owner's default: every feature on the local model", () => {
    for (const f of AI_FEATURES) expect(resolveAi(f, who(OWNER_POLICY), on())).toEqual({ ok: true, payMode: "localModel", provider: "ollama" });
    expect(grantedModes(OWNER_POLICY, "tidy")).toEqual(["localModel"]);
  });
});

describe("policies read, joined and saved over", () => {
  const row = (modes: unknown, features: unknown) => ({ modes: JSON.stringify(modes), features: JSON.stringify(features) });

  it("a stored row keeps only known modes within the policy's own; anything unreadable is not allowed", () => {
    const p = readPolicy(row(["localModel", "org", "nonsense"], { tidy: { allowed: true, modes: ["org", "localModel", "personal"] }, idea: "garbage", planning: { allowed: true, modes: ["org"] } }));
    expect(p.modes).toEqual(["localModel"]);
    expect(p.features.tidy).toEqual({ allowed: true, modes: ["localModel"] });
    expect(p.features.idea).toEqual({ allowed: false, modes: [] });
    expect(Object.keys(p.features)).toEqual([...AI_FEATURES]);
    expect(readPolicy({ modes: "{", features: "[" })).toMatchObject({ modes: [], features: { tidy: { allowed: false, modes: [] } } });
  });

  it("saved over a row: what is known is replaced, what isn't stays", () => {
    const before = row(["org", "localClaude", "localModel"], { tidy: { allowed: true, modes: ["localModel"], cap: 3 }, planning: { allowed: true, modes: ["org"] }, invented: 1 });
    const after = storePolicy(before, { modes: ["personal"], features: perFeature(() => ({ allowed: false, modes: [] })) });
    expect(JSON.parse(after.modes)).toEqual(["personal", "org", "localClaude"]);
    expect(JSON.parse(after.features)).toMatchObject({ tidy: { allowed: false, modes: [], cap: 3 }, planning: { allowed: true, modes: ["org"] }, invented: 1 });
    // No row yet, or one nothing can read: only what was asked.
    for (const none of [undefined, { modes: "{", features: "[" }])
      expect(JSON.parse(storePolicy(none, OWNER_POLICY).features)).toEqual(OWNER_POLICY.features);
  });

  it("roles join to whatever any allows; a person's own row wins; an owner without rows gets the owner's default", () => {
    const a = readPolicy(row(["localModel"], { tidy: { allowed: true, modes: ["localModel"] } }));
    const b = readPolicy(row(["personal"], { idea: { allowed: true, modes: ["personal"] } }));
    const joined = unionPolicies([a, b]);
    expect(joined?.modes).toEqual(["personal", "localModel"]);
    expect(joined?.features.tidy).toEqual({ allowed: true, modes: ["localModel"] });
    expect(joined?.features.idea).toEqual({ allowed: true, modes: ["personal"] });
    expect(unionPolicies([])).toBeNull();
    expect(effectivePolicy({ own: a, roles: [b], owner: true })).toEqual({ policy: a, source: "user" });
    expect(effectivePolicy({ own: null, roles: [a, b], owner: false })).toEqual({ policy: joined, source: "roles" });
    expect(effectivePolicy({ own: null, roles: [], owner: true })).toEqual({ policy: OWNER_POLICY, source: "owner" });
    expect(effectivePolicy({ own: null, roles: [], owner: false })).toEqual({ policy: null, source: "none" });
  });
});
