// Which way a feature runs for a person now, or why not (docs/work/ai-layer.md §1): pure,
// every input given (the registry reads them). The order: the master switch or the provider
// off, then the permission, then the policy, then the simulator, then a pay mode that can
// serve.
import type { AiFeature, AiPolicy, AiRefusal, PayMode, PolicyPayMode, ProviderId } from "@contracts/ai";
import type { OllamaRefusal } from "./providers/ollama";

/** The server's side: the master switch, the local model (on, and refused or not), Claude through the API (on or off), the simulator. */
export type AiState = {
  enabled: boolean;
  ollama: { enabled: boolean; refusal: OllamaRefusal | null };
  claude: { enabled: boolean };
  simulator: boolean;
};

/** The person's side: the permission, the policy in effect (none: nothing allowed), and whether they have a key of their own. */
export type AiPerson = { useAi: boolean; policy: AiPolicy | null; personalKey: boolean };

export type Resolution = { ok: true; payMode: PayMode; provider: ProviderId } | { ok: false; refusal: AiRefusal };

/** The pay modes the policy grants for `feature`: allowed, among the policy's modes. */
export function grantedModes(policy: AiPolicy | null, feature: AiFeature): PolicyPayMode[] {
  if (!policy) return [];
  const f = policy.features[feature];
  if (!f.allowed) return [];
  return f.modes.filter((m) => policy.modes.includes(m));
}

/** Whether the person may use `feature` at all (permission and policy), whatever the server's state. */
export const featureGranted = (person: AiPerson, feature: AiFeature): boolean => person.useAi && grantedModes(person.policy, feature).length > 0;

const refused = (refusal: AiRefusal): Resolution => ({ ok: false, refusal });

export function resolveAi(feature: AiFeature, person: AiPerson, state: AiState): Resolution {
  // 1. Turned off by the administrator: everything, or every provider (the local model and Claude).
  if (!state.enabled || (!state.ollama.enabled && !state.claude.enabled)) return refused("off");
  // 2. The permission.
  if (!person.useAi) return refused("forbidden");
  // 3. The policy.
  const modes = grantedModes(person.policy, feature);
  if (modes.length === 0) return refused("notAllowed");
  // 4. The simulator (tests, demos) stands in for every provider.
  if (state.simulator) return { ok: true, payMode: "simulator", provider: "simulator" };
  // 5. The person's own key with Claude on, then the local model when granted, on and allowed here.
  if (modes.includes("personal") && state.claude.enabled && person.personalKey) return { ok: true, payMode: "personal", provider: "claude" };
  if (modes.includes("localModel") && state.ollama.enabled) return state.ollama.refusal === null ? { ok: true, payMode: "localModel", provider: "ollama" } : refused("noProvider");
  // What is missing: the person's key (Claude on, a key allowed), else every way granted is off.
  return refused(modes.includes("personal") && state.claude.enabled ? "noCredential" : "off");
}
