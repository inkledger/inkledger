// The AI layer's vocabulary (docs/work/ai-layer.md §0), shared by the server and the page:
// the features that call a model, how a run is paid, why one is refused, which pay modes a
// feature may use, a policy as stored and as read, and what the ai router answers. Plain
// types only (no zod on the client).

/** Everything in inkledger that calls a model. */
export const AI_FEATURES = ["tidy", "summary", "idea", "planner", "deskChat", "planning", "chatAgent"] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

/** One value per feature, each made by `make`: every feature named, so a new one doesn't compile until it is here. */
export const perFeature = <T>(make: (feature: AiFeature) => T): Record<AiFeature, T> => ({
  tidy: make("tidy"),
  summary: make("summary"),
  idea: make("idea"),
  planner: make("planner"),
  deskChat: make("deskChat"),
  planning: make("planning"),
  chatAgent: make("chatAgent"),
});

/**
 * How a run is executed and paid: the organisation's key (issue planning and the chat
 * agent), the user's own API key, the user's own Claude Code on their desktop, a local
 * model, or the simulator (tests).
 */
export const PAY_MODES = ["org", "personal", "localClaude", "localModel", "simulator"] as const;
export type PayMode = (typeof PAY_MODES)[number];

/** The pay modes a policy may grant (the simulator is the tests', never granted). */
export const POLICY_PAY_MODES = ["org", "personal", "localClaude", "localModel"] as const;
export type PolicyPayMode = (typeof POLICY_PAY_MODES)[number];

/** Why a feature can't run now: one list for every surface. */
export const AI_REFUSALS = ["off", "forbidden", "notAllowed", "noCredential", "noProvider", "noDesktop", "noScope", "optedOut", "budget"] as const;
export type AiRefusal = (typeof AI_REFUSALS)[number];

/** Who serves a run: a local model, the simulator, Claude through the API (a personal or the organisation's key), or the person's own Claude Code (local mode). */
export type ProviderId = "ollama" | "simulator" | "claude" | "claudeCode";

/**
 * The allowed combinations (§0), enforced when a policy is saved and again when a run is
 * resolved: the organisation's key serves issue planning and the chat agent only (D1),
 * never a note, an idea, the planner or the Desk's chat.
 */
export const PAY_MODES_FOR: Readonly<Record<AiFeature, readonly PolicyPayMode[]>> = {
  tidy: ["personal", "localModel"],
  summary: ["personal", "localModel"],
  idea: ["personal", "localModel"],
  planner: ["personal", "localModel"],
  deskChat: ["personal", "localModel"],
  planning: ["org", "personal", "localClaude"],
  chatAgent: ["org", "personal", "localClaude"],
};

/** Whether `mode` may ever serve `feature` (the combination table). */
export const combinationAllowed = (feature: AiFeature, mode: PayMode): boolean => (PAY_MODES_FOR[feature] as readonly string[]).includes(mode);

/** One feature in a policy: allowed or not, and how it may be paid. */
export type AiFeaturePolicy = { allowed: boolean; modes: PolicyPayMode[] };

/** When issue planning starts: on assignment, or by hand. */
export type PlanningTrigger = "auto" | "manual";

/** Caps a policy sets over the server's (batch 5 reads them); a name per cap, a number each. */
export type AiBudgets = Record<string, number>;

/** What a person may use and how: from their own row, their roles' rows, or the owner's default. */
export type AiPolicy = {
  modes: PolicyPayMode[];
  features: Record<AiFeature, AiFeaturePolicy>;
  planningTrigger: PlanningTrigger;
  budgets: AiBudgets | null;
};

/** Where an effective policy comes from. */
export type AiPolicySource = "user" | "roles" | "owner" | "none";

/** A policy row as Settings › AI lists it: for one role or one person. */
export type AiPolicyRow = AiPolicy & {
  id: number;
  roleId: number | null;
  roleKey: string | null;
  userId: number | null;
  userLabel: string | null;
  updatedAt: number;
};

/** A feature that runs now: who pays, which provider serves it, and whether what it reads leaves the network (Claude). */
export type AiFeatureReady = { payMode: PayMode; provider: ProviderId; leavesNetwork: boolean };
/** A feature that doesn't, and why. */
export type AiFeatureRefused = { refusal: AiRefusal };
export type AiFeatureStatus = AiFeatureReady | AiFeatureRefused;

/** ai.status: every feature for the caller. */
export type AiStatus = { features: Record<AiFeature, AiFeatureStatus> };

/** What auth.me says of AI: the server's master switch (absent from an older server: read as on), and per feature whether the account may use it (permission and policy; all false while the switch is off). */
export type AiAccess = { enabled?: boolean; features: Record<AiFeature, boolean> };

/** The Ollama settings an admin may set over the environment's (a field unset keeps the environment's). */
export type OllamaSettings = { enabled: boolean; url?: string; model?: string; chatModel?: string };

/** The Claude models an admin may choose (the current generation; the default is the most capable Opus). */
export const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];
/** How much the model thinks before it answers: its cost and its wait. */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];
/** Claude through the API: on or off (off until an admin turns it on), the model and its effort. */
export type ClaudeSettings = { enabled: boolean; model: ClaudeModel; effort: ClaudeEffort };
export const DEFAULT_CLAUDE: ClaudeSettings = { enabled: false, model: "claude-opus-5-5", effort: "medium" };
/** What is stored; a server from before Claude has no `claude` (the default then). */
export type AiProvidersSettings = { ollama: OllamaSettings; claude?: ClaudeSettings };

/**
 * The caps on what the organisation pays (its keys), null for none: runs per person a day, units
 * (tokens in + out) per person a month, per organisation key a month, and in all a month. A person's
 * own key and their own computer never count against them.
 */
export const AI_BUDGET_CAPS = ["runsPerUserDay", "unitsPerUserMonth", "unitsPerOrgKeyMonth", "orgUnitsMonth"] as const;
export type AiBudgetCap = (typeof AI_BUDGET_CAPS)[number];
export type AiBudgetCaps = Record<AiBudgetCap, number | null>;
export const NO_CAPS: AiBudgetCaps = { runsPerUserDay: null, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: null };

/** Why a key didn't answer a test: refused (wrong, revoked), the API unreachable, or too many requests now. */
export type AiKeyProblem = "auth" | "unreachable" | "rateLimited";
export type AiKeyTest = { ok: true } | { ok: false; kind: AiKeyProblem };

/** An organisation key as Settings › AI lists it (never the key: its last four characters). */
export type AiOrgKeyView = {
  id: number;
  name: string;
  last4: string;
  monthlyUnitCap: number | null;
  disabled: boolean;
  verifiedAt: number | null;
  createdAt: number;
  /** The people it pays for. */
  users: { id: number; label: string }[];
  /** Units it paid this month. */
  monthUnits: number;
};

/** What a person used this month, by who paid. */
export type AiUsageSummary = { month: string; runs: number; byPayer: { paidBy: PayMode; runs: number; units: number }[] };

/** Why a local model is refused (unset, a public address, a host that doesn't resolve), or unreachable when tested. */
export type OllamaProblem = "unset" | "public" | "unresolved" | "unreachable";

/** ai.admin.get: the master switch, what is stored, and what is in effect (never a secret). */
export type AiAdminView = {
  enabled: boolean;
  providers: AiProvidersSettings;
  effective: {
    ollama: { enabled: boolean; url: string | null; model: string; chatModel: string; allowPublic: boolean; refusal: OllamaProblem | null };
    claude: ClaudeSettings;
  };
  budgets: AiBudgetCaps;
  /** What the organisation's keys paid this month, in all. */
  orgMonthUnits: number;
};

/** ai.me.get: the caller's own AI settings and the policy in effect. */
export type AiMe = {
  autoPlanOptOut: boolean;
  localSeenAt: number | null;
  localVersion: string | null;
  policy: AiPolicy | null;
  policySource: AiPolicySource;
  /** The caller's own Claude API key: its last four characters and when it last answered a test. */
  personalKey: { last4: string; verifiedAt: number | null } | null;
  /** The organisation key assigned to the caller (issue planning only). */
  orgKey: { name: string; disabled: boolean } | null;
  usage: AiUsageSummary;
};
