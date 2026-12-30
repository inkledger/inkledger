// The one way into a model (docs/work/ai-layer.md §1): every feature asks here, for one
// person, which provider serves it and how it is paid, or why it can't run. The server's
// state (master switch, Ollama and Claude settings, the simulator) is read on each call: tests
// and admins change it while running. The decision itself is resolveAi (pure). A call paid with
// the person's own key is recorded (api/ai/usage.ts) without the feature knowing.
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { perFeature, type AiAccess, type ClaudeSettings, type AiFeature, type AiFeatureStatus, type AiRefusal, type AiStatus, type PayMode, type ProviderId } from "@contracts/ai";
import { eq, sql } from "drizzle-orm";
import { aiUserSettings, users, type User } from "@db/schema";
import { getDb } from "../queries/connection";
import { env } from "../lib/env";
import { holds, userById, withAccess, type Account } from "../queries/accounts";
import { personalKeyOf } from "./keys";
import { policyOf } from "./policy";
import { claudeProviderFor } from "./providers/claude";
import { ollamaProviderFor, ollamaRefusal } from "./providers/ollama";
import { simulatorProvider } from "./providers/simulator";
import { featureGranted, resolveAi, type AiPerson, type AiState } from "./resolve";
import { AiOffCause } from "./off";
import { aiEnabled, effectiveClaude, effectiveOllama, storedProviders, type OllamaConfig } from "./settings";
import { AiError, type AiProvider, type AiUsage } from "./types";
import { recordUsage } from "./usage";

/** A feature that runs now (its provider, who pays), or why not. */
export type AiChoice = { ok: true; provider: AiProvider; payMode: PayMode } | { ok: false; refusal: AiRefusal };

/** The server's state now, and the Ollama and Claude settings in effect. */
export type LoadedAi = { state: AiState; ollama: OllamaConfig; claude: ClaudeSettings };

/** The server's state now. */
export async function loadAiState(): Promise<LoadedAi> {
  const [enabled, stored] = await Promise.all([aiEnabled(), storedProviders()]);
  const ollama = effectiveOllama(stored);
  const claude = effectiveClaude(stored);
  const simulator = env.ollamaSimulator !== null;
  const refusal = simulator ? null : await ollamaRefusal({ url: ollama.url, allowPublic: ollama.allowPublic, simulator: env.ollamaSimulator });
  return { state: { enabled, ollama: { enabled: ollama.enabled, refusal }, claude: { enabled: claude.enabled }, simulator }, ollama, claude };
}

const isAccount = (who: User | Account): who is Account => "access" in who;

/** The account with its access, from a user, an account or an id (gone: null). */
async function accountOf(who: User | Account | number): Promise<Account | null> {
  if (typeof who === "number") {
    const found = await userById(who);
    return found ? withAccess(found) : null;
  }
  return isAccount(who) ? who : withAccess(who);
}

const NOBODY: AiPerson = { useAi: false, policy: null, personalKey: false };

/** The person's side of a decision: the permission, then the policy and whether they keep a key of their own (read only with the permission). */
async function personOf(user: Account): Promise<AiPerson> {
  if (!holds(user, "useAi")) return NOBODY;
  const [{ policy }, [row]] = await Promise.all([
    policyOf(user),
    getDb()
      .select({ personalKey: sql<boolean>`${aiUserSettings.sealedKey} is not null`.mapWith(Boolean) })
      .from(users)
      .leftJoin(aiUserSettings, eq(aiUserSettings.userId, users.id))
      .where(eq(users.id, user.id))
      .limit(1),
  ]);
  return { useAi: true, policy, personalKey: Boolean(row?.personalKey) };
}

type Metered = { userId: number; feature: AiFeature; paidBy: PayMode };

/** A run over, recorded; a failure to record never fails the answer. */
function record(m: Metered, usage: AiUsage | null): Promise<void> {
  return recordUsage({ userId: m.userId, feature: m.feature, provider: "claude", paidBy: m.paidBy, orgKeyId: null }, usage).catch((e: unknown) => {
    console.error("[ai] usage not recorded:", e instanceof Error ? e.message : e);
  });
}

/** Claude paid with the person's own key, every call recorded (what it used, when Claude said). */
export function metered(provider: AiProvider, m: Metered): AiProvider {
  return {
    id: provider.id,
    model: provider.model,
    tools: () => provider.tools(),
    async chat(schema, messages, o = {}) {
      let used: AiUsage | null = null;
      try {
        return await provider.chat(schema, messages, { ...o, onUsage: (u) => ((used = u), o.onUsage?.(u)) });
      } finally {
        await record(m, used);
      }
    },
    async *streamChat(messages, o = {}) {
      let used: AiUsage | null = null;
      try {
        yield* provider.streamChat(messages, { ...o, onUsage: (u) => ((used = u), o.onUsage?.(u)) });
      } finally {
        await record(m, used);
      }
    },
  };
}

/** A feature asked for: its provider, or why not. */
async function chosen(feature: AiFeature, person: AiPerson, loaded: LoadedAi, userId: number): Promise<AiChoice> {
  const r = resolveAi(feature, person, loaded.state);
  if (!r.ok) return r;
  if (r.provider === "simulator") return { ok: true, payMode: r.payMode, provider: simulatorProvider };
  if (r.provider === "ollama") return { ok: true, payMode: r.payMode, provider: ollamaProviderFor(loaded.ollama) };
  if (r.provider !== "claude" || r.payMode !== "personal") return { ok: false, refusal: "noProvider" };
  // Kept, but no credential key opens it any more (keys-status says so): as if there were none.
  const key = await personalKeyOf(userId);
  if (!key) return { ok: false, refusal: "noCredential" };
  return { ok: true, payMode: "personal", provider: metered(claudeProviderFor({ key, model: loaded.claude.model, effort: loaded.claude.effort }), { userId, feature, paidBy: "personal" }) };
}

/** Whether `feature` runs for this person now, through which provider, paid how. */
export async function aiFor(who: User | Account | number, feature: AiFeature): Promise<AiChoice> {
  const user = await accountOf(who);
  if (!user) return { ok: false, refusal: "forbidden" };
  const [person, loaded] = await Promise.all([personOf(user), loadAiState()]);
  return chosen(feature, person, loaded, user.id);
}

/** Whether what a provider reads leaves the network: to Anthropic, for Claude. */
export const leavesNetwork = (provider: ProviderId): boolean => provider === "claude";

/** Every feature for this person (ai.status): who pays and which provider, or why not, and whether what it reads leaves the network. */
export async function aiStatusFor(who: User | Account): Promise<AiStatus> {
  const user = await accountOf(who);
  const [person, loaded] = await Promise.all([user ? personOf(user) : Promise.resolve(NOBODY), loadAiState()]);
  return {
    features: perFeature((f): AiFeatureStatus => {
      const r = resolveAi(f, person, loaded.state);
      return r.ok ? { payMode: r.payMode, provider: r.provider, leavesNetwork: leavesNetwork(r.provider) } : { refusal: r.refusal };
    }),
  };
}

/** What auth.me says: the master switch, and per feature permission and policy (no query without useAi). Off, every feature is false: nothing is drawn (Settings › AI stays for who may turn it on). */
export async function aiAccessOf(user: Account): Promise<AiAccess> {
  const [person, enabled] = await Promise.all([personOf(user), aiEnabled()]);
  return { enabled, features: perFeature((f) => enabled && featureGranted(person, f)) };
}

/** A refusal as an error the page shows: no permission is FORBIDDEN, anything else "can't run now" in its words. */
export function refusalError(refusal: AiRefusal): TRPCError {
  if (refusal === "forbidden") return new TRPCError({ code: "FORBIDDEN", message: t("server.auth.notAllowed") });
  if (refusal === "off") return new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ai.off"), cause: new AiOffCause() });
  if (refusal === "notAllowed") return new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ai.notAllowed") });
  return new TRPCError({ code: "PRECONDITION_FAILED", message: refusalText(refusal) });
}

/** Why a feature that is allowed can't run now, in words: the key that is missing, the budget, or no model. */
export function refusalText(refusal: AiRefusal): string {
  if (refusal === "noCredential") return t("server.ai.noKey");
  if (refusal === "budget") return t("server.ai.budget");
  return t("server.ideas.llmOff");
}

/** The provider for `feature` for this person, else the refusal as an error (refusalError). */
export async function requireAi(who: User | Account, feature: AiFeature): Promise<AiProvider> {
  const ai = await aiFor(who, feature);
  if (!ai.ok) throw refusalError(ai.refusal);
  return ai.provider;
}

/** A failed model call in words, by who failed (the local model, or Claude) and how; and as which error. */
export function aiErrorText(e: AiError): { code: "TIMEOUT" | "BAD_GATEWAY" | "TOO_MANY_REQUESTS" | "PRECONDITION_FAILED"; message: string } {
  if (e.kind === "budget") return { code: "PRECONDITION_FAILED", message: t("server.ai.budget") };
  if (e.provider === "local") {
    if (e.kind === "slow") return { code: "TIMEOUT", message: t("server.ideas.llmSlow") };
    if (e.kind === "bad") return { code: "BAD_GATEWAY", message: t("server.ideas.llmBad") };
    return { code: "BAD_GATEWAY", message: t("server.ideas.llmUnreachable") };
  }
  if (e.kind === "slow") return { code: "TIMEOUT", message: t("server.ai.claudeSlow") };
  if (e.kind === "bad") return { code: "BAD_GATEWAY", message: t("server.ai.claudeBad") };
  if (e.kind === "auth") return { code: "PRECONDITION_FAILED", message: t("server.ai.keyRefused") };
  if (e.kind === "rateLimited") return { code: "TOO_MANY_REQUESTS", message: t("server.ai.busy") };
  if (e.kind === "refused") return { code: "BAD_GATEWAY", message: t("server.ai.declined") };
  return { code: "BAD_GATEWAY", message: t("server.ai.claudeUnreachable") };
}

/** A model's answer, its failures said in words (slow, unusable, unreachable, a key refused…). */
export async function askAi<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (e) {
    if (!(e instanceof AiError)) throw e;
    throw new TRPCError(aiErrorText(e));
  }
}
