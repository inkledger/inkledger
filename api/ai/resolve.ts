// Which way a feature runs for a person now, or why not (docs/work/ai-layer.md §1): pure,
// every input given (the registry reads them). The order: the master switch or the provider
// off, then the permission, then the policy, then the simulator, then a pay mode that can
// serve. The organisation's key is never chosen for a note, an idea, the planner or the
// Desk's chat (the combination table, contracts/ai.ts).
import { PAY_MODES_FOR, combinationAllowed, type AiFeature, type AiPolicy, type AiRefusal, type PayMode, type PolicyPayMode, type ProviderId } from "@contracts/ai";
import type { OllamaRefusal } from "./providers/ollama";

/**
 * The server's side: the master switch, the local model (on, and refused or not), Claude through
 * the API (on or off), whether a runner can run an agent for issue planning (batch 6), the simulator.
 */
export type AiState = {
  enabled: boolean;
  ollama: { enabled: boolean; refusal: OllamaRefusal | null };
  claude: { enabled: boolean };
  runner: boolean;
  simulator: boolean;
};

/**
 * The person's side: the permission, the policy in effect (none: nothing allowed), whether their
 * desktop's Claude Code was ever seen (local mode), whether they have a key of their own, and
 * whether an organisation key (on) is assigned to them.
 */
export type AiPerson = { useAi: boolean; policy: AiPolicy | null; desktopSeen: boolean; personalKey: boolean; orgKey: boolean };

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
 * 5. Issue planning: a personal key, then the organisation's — both run as an agent on the runner,
 * so only with Claude on and a runner there — then the person's own Claude Code once their desktop
 * has been seen. Nothing is chosen that no one could run: a way with its key but nothing to run it
 * is skipped (the person's desktop may still serve); a local mode never seen is noDesktop.
 */
function planningMode(modes: readonly PolicyPayMode[], person: AiPerson, state: AiState): Resolution {
  const api = state.claude.enabled && state.runner;
  const personal = modes.includes("personal") && person.personalKey;
  const org = modes.includes("org") && person.orgKey;
  if (api && personal) return { ok: true, payMode: "personal", provider: "claude" };
  if (api && org) return { ok: true, payMode: "org", provider: "claude" };
  if (modes.includes("localClaude")) return person.desktopSeen ? { ok: true, payMode: "localClaude", provider: "claudeCode" } : refused("noDesktop");
  return refused(personal || org ? (state.claude.enabled ? "noProvider" : "off") : "noCredential");
}

export function resolveAi(feature: AiFeature, person: AiPerson, state: AiState): Resolution {
  const local = servedLocally(feature);
  // 1. Turned off by the administrator: everything, or every provider that could serve it (the local model and Claude).
  if (!state.enabled || (local && !state.ollama.enabled && !state.claude.enabled)) return refused("off");
  // 2. The permission.
  if (!person.useAi) return refused("forbidden");
  // 3. The policy.
  const modes = grantedModes(person.policy, feature);
  if (modes.length === 0) return refused("notAllowed");
  // The chat agent: no provider before batch 9.
  if (feature === "chatAgent") return refused("noProvider");
  // 4. The simulator (tests, demos) stands in for every provider.
  if (state.simulator) return { ok: true, payMode: "simulator", provider: "simulator" };
  if (!local) return planningMode(modes, person, state);
  // 6. The person's own key with Claude on, then the local model when granted, on and allowed here. Never the organisation's key.
  if (modes.includes("personal") && state.claude.enabled && person.personalKey) return { ok: true, payMode: "personal", provider: "claude" };
  if (modes.includes("localModel") && state.ollama.enabled) return state.ollama.refusal === null ? { ok: true, payMode: "localModel", provider: "ollama" } : refused("noProvider");
  // What is missing: the person's key (Claude on, a key allowed), else every way granted is off.
  return refused(modes.includes("personal") && state.claude.enabled ? "noCredential" : "off");
}
