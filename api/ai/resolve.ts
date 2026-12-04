// Which way a feature runs for a person now, or why not (docs/work/ai-layer.md §1): pure,
// every input given (the registry reads them). The order: the master switch or the provider
// off, then the permission, then the policy, then the simulator, then a pay mode that can
// serve. The organisation's key is never chosen for a note, an idea, the planner or the
// Desk's chat (the combination table, contracts/ai.ts).
import { PAY_MODES_FOR, combinationAllowed, type AiFeature, type AiPolicy, type AiRefusal, type PayMode, type PolicyPayMode, type ProviderId } from "@contracts/ai";
import type { OllamaRefusal } from "./providers/ollama";

/** The server's side: the master switch, the local model (on, and refused or not), the simulator. */
export type AiState = {
  enabled: boolean;
  ollama: { enabled: boolean; refusal: OllamaRefusal | null };
  simulator: boolean;
};

/** The person's side: the permission, the policy in effect (none: nothing allowed), and whether their desktop's Claude Code was ever seen (local mode). */
export type AiPerson = { useAi: boolean; policy: AiPolicy | null; desktopSeen: boolean };

export type Resolution = { ok: true; payMode: PayMode; provider: ProviderId } | { ok: false; refusal: AiRefusal };

/** What a local model serves (and so the simulator): the features localModel may pay for. */
export const servedLocally = (feature: AiFeature): boolean => combinationAllowed(feature, "localModel");

/** The pay modes the policy grants for `feature`: allowed, among the policy's modes, within the table. */
export function grantedModes(policy: AiPolicy | null, feature: AiFeature): PolicyPayMode[] {
  if (!policy) return [];
  const f = policy.features[feature];
  if (!f.allowed) return [];
  return PAY_MODES_FOR[feature].filter((m) => f.modes.includes(m) && policy.modes.includes(m));
}

/** Whether the person may use `feature` at all (permission and policy), whatever the server's state. */
export const featureGranted = (person: AiPerson, feature: AiFeature): boolean => person.useAi && grantedModes(person.policy, feature).length > 0;

const refused = (refusal: AiRefusal): Resolution => ({ ok: false, refusal });

/**
 * 5. Issue planning: a personal key, then the organisation's (batch 5), then the person's own
 * Claude Code once their desktop has been seen. Nothing is chosen that no one could run: a
 * local mode never seen is noDesktop.
 */
function planningMode(modes: readonly PolicyPayMode[], person: AiPerson): Resolution {
  if (modes.includes("localClaude")) return person.desktopSeen ? { ok: true, payMode: "localClaude", provider: "claudeCode" } : refused("noDesktop");
  return refused("noCredential");
}

export function resolveAi(feature: AiFeature, person: AiPerson, state: AiState): Resolution {
  const local = servedLocally(feature);
  // 1. Turned off by the administrator: everything, or the one provider that serves it (Ollama, until batch 5 adds Claude).
  if (!state.enabled || (local && !state.ollama.enabled)) return refused("off");
  // 2. The permission.
  if (!person.useAi) return refused("forbidden");
  // 3. The policy.
  const modes = grantedModes(person.policy, feature);
  if (modes.length === 0) return refused("notAllowed");
  // The chat agent: no provider before batch 9.
  if (feature === "chatAgent") return refused("noProvider");
  // 4. The simulator (tests, demos) stands in for every provider.
  if (state.simulator) return { ok: true, payMode: "simulator", provider: "simulator" };
  if (!local) return planningMode(modes, person);
  // 6. The local model when granted and allowed here; a personal key (batch 5) isn't there yet. Never the organisation's key.
  if (modes.includes("localModel")) return state.ollama.refusal === null ? { ok: true, payMode: "localModel", provider: "ollama" } : refused("noProvider");
  return refused("noCredential");
}
