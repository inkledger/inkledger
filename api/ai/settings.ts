// The AI layer's server-wide switches (docs/work/ai-layer.md §2): the master switch
// ("ai.enabled", on unless an admin turns it off) and the providers ("ai.providers"),
// whose fields override the environment's only when set. OLLAMA_ALLOW_PUBLIC and the
// simulator stay environment-only. Read on each call: tests change env while running.
import { z } from "zod";
import type { AiProvidersSettings } from "@contracts/ai";
import { env, storeUrl } from "../lib/env";
import { getServerSetting } from "../lib/serverSettings";

export const AI_ENABLED_KEY = "ai.enabled";
export const AI_PROVIDERS_KEY = "ai.providers";

/** An address an admin may give Ollama: http(s), no user or password in it (they would end in the settings and the log). */
export const ollamaUrlSchema = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((u) => {
    const parsed = new URL(u);
    return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password;
  });

/** What an admin may store for Ollama: an address, model names. */
export const ollamaSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  url: ollamaUrlSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  chatModel: z.string().trim().min(1).max(200).optional(),
});
export const aiProvidersSchema = z.strictObject({ ollama: ollamaSettingsSchema });

/** Nothing stored: Ollama on, every field the environment's. */
export const DEFAULT_PROVIDERS: AiProvidersSettings = { ollama: { enabled: true } };

/** The Ollama settings in effect: the stored fields over the environment's (allowPublic always the environment's). */
export type OllamaConfig = { enabled: boolean; url: string | null; model: string; chatModel: string; allowPublic: boolean };

/** The environment's Ollama settings, as read now. */
export const envOllama = (): OllamaConfig => ({
  enabled: true,
  url: env.ollamaUrl,
  model: env.ollamaModel,
  chatModel: env.ollamaChatModel,
  allowPublic: env.ollamaAllowPublic,
});

/** Stored fields over the environment's; a URL kept as the environment's is (storeUrl). */
export function effectiveOllama(stored: AiProvidersSettings, base: OllamaConfig = envOllama()): OllamaConfig {
  const s = stored.ollama;
  return {
    enabled: s.enabled,
    url: s.url ? storeUrl(s.url) : base.url,
    model: s.model ?? base.model,
    chatModel: s.chatModel ?? base.chatModel,
    allowPublic: base.allowPublic,
  };
}

/** Whether the AI layer is on (the master switch). */
export async function aiEnabled(): Promise<boolean> {
  return (await getServerSetting<unknown>(AI_ENABLED_KEY, true)) !== false;
}

/** The providers as stored, checked (anything unreadable is the default). */
export async function storedProviders(): Promise<AiProvidersSettings> {
  const parsed = aiProvidersSchema.safeParse(await getServerSetting<unknown>(AI_PROVIDERS_KEY, DEFAULT_PROVIDERS));
  return parsed.success ? parsed.data : DEFAULT_PROVIDERS;
}

/** The Ollama settings in effect now. */
export const ollamaConfig = async (): Promise<OllamaConfig> => effectiveOllama(await storedProviders());
