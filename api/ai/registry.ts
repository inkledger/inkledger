// The one way into a model (docs/work/ai-layer.md): every feature asks here which
// provider serves it, and whether one can now. Today: the simulator when set (read on
// each call: tests switch it while running), else the local Ollama when allowed.
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { env } from "../lib/env";
import { ollamaProvider, ollamaRefusal } from "./providers/ollama";
import { simulatorProvider } from "./providers/simulator";
import { AiError, type AiFeature, type AiProvider, type AiRefusal } from "./types";

/** What a local model (or the simulator) serves: issue planning and the chat agent need Claude. */
const LOCAL_FEATURES: ReadonlySet<AiFeature> = new Set<AiFeature>(["tidy", "summary", "idea", "planner", "deskChat"]);

/** The provider that serves `feature` now (whether it may run: aiRefusal). */
export function providerFor(feature: AiFeature): AiProvider {
  if (!LOCAL_FEATURES.has(feature)) throw new AiError("refused", `no provider serves ${feature} yet`);
  return env.ollamaSimulator ? simulatorProvider : ollamaProvider;
}

/** Why `feature` can't run now, or null when it can. */
export async function aiRefusal(feature: AiFeature): Promise<AiRefusal | null> {
  if (!LOCAL_FEATURES.has(feature)) return "noProvider";
  if (env.ollamaSimulator) return null;
  return (await ollamaRefusal()) === null ? null : "noProvider";
}

/** The provider for `feature`, else PRECONDITION_FAILED ("model off"). */
export async function requireAi(feature: AiFeature): Promise<AiProvider> {
  if ((await aiRefusal(feature)) !== null) throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.ideas.llmOff") });
  return providerFor(feature);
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
