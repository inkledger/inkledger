// The one way into a model (docs/work/ai-layer.md §1): every feature asks here, for one
// person, which provider serves it and how it is paid, or why it can't run. The server's
// state (master switch, Ollama settings, the simulator) is read on each call: tests and
// admins change it while running. The decision itself is resolveAi (pure).
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { perFeature, type AiAccess, type AiFeature, type AiFeatureStatus, type AiRefusal, type AiStatus, type PayMode } from "@contracts/ai";
import type { User } from "@db/schema";
import { env } from "../lib/env";
import { holds, userById, withAccess, type Account } from "../queries/accounts";
import { policyOf } from "./policy";
import { ollamaProviderFor, ollamaRefusal } from "./providers/ollama";
import { simulatorProvider } from "./providers/simulator";
import { featureGranted, resolveAi, type AiPerson, type AiState } from "./resolve";
import { aiEnabled, ollamaConfig, type OllamaConfig } from "./settings";
import { AiError, type AiProvider } from "./types";

/** A feature that runs now (its provider, who pays), or why not. */
export type AiChoice = { ok: true; provider: AiProvider; payMode: PayMode } | { ok: false; refusal: AiRefusal };

/** The server's state now, and the Ollama settings in effect. */
export async function loadAiState(): Promise<{ state: AiState; ollama: OllamaConfig }> {
  const [enabled, ollama] = await Promise.all([aiEnabled(), ollamaConfig()]);
  const simulator = env.ollamaSimulator !== null;
  const refusal = simulator ? null : await ollamaRefusal({ url: ollama.url, allowPublic: ollama.allowPublic, simulator: env.ollamaSimulator });
  return { state: { enabled, ollama: { enabled: ollama.enabled, refusal }, simulator }, ollama };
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

/** The person's side of a decision: the permission, and the policy only when it matters (one query). */
async function personOf(user: Account): Promise<AiPerson> {
  if (!holds(user, "useAi")) return { useAi: false, policy: null };
  return { useAi: true, policy: (await policyOf(user)).policy };
}

function chosen(feature: AiFeature, person: AiPerson, loaded: { state: AiState; ollama: OllamaConfig }): AiChoice {
  const r = resolveAi(feature, person, loaded.state);
  if (!r.ok) return r;
  return { ok: true, payMode: r.payMode, provider: r.provider === "simulator" ? simulatorProvider : ollamaProviderFor(loaded.ollama) };
}

/** Whether `feature` runs for this person now, through which provider, paid how. */
export async function aiFor(who: User | Account | number, feature: AiFeature): Promise<AiChoice> {
  const user = await accountOf(who);
  if (!user) return { ok: false, refusal: "forbidden" };
  const [person, loaded] = await Promise.all([personOf(user), loadAiState()]);
  return chosen(feature, person, loaded);
}

/** Every feature for this person (ai.status): who pays and which provider, or why not. Nothing leaves the network before batch 5. */
export async function aiStatusFor(who: User | Account): Promise<AiStatus> {
  const user = await accountOf(who);
  const [person, loaded] = await Promise.all([user ? personOf(user) : Promise.resolve<AiPerson>({ useAi: false, policy: null }), loadAiState()]);
  return {
    features: perFeature((f): AiFeatureStatus => {
      const r = resolveAi(f, person, loaded.state);
      return r.ok ? { payMode: r.payMode, provider: r.provider, leavesNetwork: false } : { refusal: r.refusal };
    }),
  };
}

/** What auth.me says: per feature, permission and policy (no query without useAi). */
export async function aiAccessOf(user: Account): Promise<AiAccess> {
  const person = await personOf(user);
  return { features: perFeature((f) => featureGranted(person, f)) };
}

/** A refusal as an error the page shows: no permission is FORBIDDEN, anything else "can't run now" in its words. */
export function refusalError(refusal: AiRefusal): TRPCError {
  if (refusal === "forbidden") return new TRPCError({ code: "FORBIDDEN", message: t("server.auth.notAllowed") });
  if (refusal === "off") return new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ai.off") });
  if (refusal === "notAllowed") return new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ai.notAllowed") });
  return new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ideas.llmOff") });
}

/** The provider for `feature` for this person, else the refusal as an error (refusalError). */
export async function requireAi(who: User | Account, feature: AiFeature): Promise<AiProvider> {
  const ai = await aiFor(who, feature);
  if (!ai.ok) throw refusalError(ai.refusal);
  return ai.provider;
}

/** A model's answer, its failures said in words (slow, unusable, unreachable). */
export async function askAi<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (e) {
    if (!(e instanceof AiError)) throw e;
    if (e.kind === "slow") throw new TRPCError({ code: "TIMEOUT", message: t("server.ideas.llmSlow") });
    if (e.kind === "bad") throw new TRPCError({ code: "BAD_GATEWAY", message: t("server.ideas.llmBad") });
    throw new TRPCError({ code: "BAD_GATEWAY", message: t("server.ideas.llmUnreachable") });
  }
}
