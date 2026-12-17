// The canary's light switch (the Cluster page): off, the canary process keeps running and beating
// but serves no app. Every request but its health, readiness and version answers 503 with a link to
// production; it runs no background job anyway (api/roles.ts). Changing what the canary runs stays
// with scripts/docker-update.mjs --cluster --canary: nothing here touches a container.
import type { MiddlewareHandler } from "hono";
import { t } from "@contracts/i18n";
import { getServerSetting, setServerSetting } from "../lib/serverSettings";
import { listen, notify } from "../lib/pgListen";
import { closeAllStreams } from "../lib/userEvents";
import { productionUrl } from "./registry";

/** The server setting: the canary serves the app (true, the default) or only says where production is. */
export const CANARY_KEY = "canary.enabled";
/** Told to every process when the switch moves: the canary reads it at once, not at its next beat. */
const CHANNEL = "cluster_canary";

/** Paths a canary always answers: compose's and the deploy script's checks, the apps' version gate. */
export const CANARY_ALWAYS = new Set(["/api/health", "/api/ready", "/api/version"]);

export const canaryEnabled = (): Promise<boolean> => getServerSetting<boolean>(CANARY_KEY, true).then((v) => v !== false);

/** Sets the switch and tells every process. */
export async function setCanaryEnabled(enabled: boolean): Promise<void> {
  await setServerSetting(CANARY_KEY, enabled);
  notify(CHANNEL, enabled ? "on" : "off");
}

/** What the gate reads per request: kept in memory, refreshed on the beat and when told. */
export type CanaryState = { on: boolean; production: string | null };

let state: CanaryState = { on: true, production: null };
export const canaryState = (): CanaryState => state;

/** Reads the switch and production's address again (a database not reachable keeps what was known). */
export async function refreshCanary(): Promise<CanaryState> {
  const [on, production] = await Promise.all([canaryEnabled(), productionUrl()]);
  const wasOn = state.on;
  state = { on, production };
  // Switched off: open live streams end, so their pages ask again and land on the notice.
  if (wasOn && !on) closeAllStreams();
  return state;
}

/** On a canary: the switch read now and whenever it moves; the beat reads it again too (refreshCanary). */
export function watchCanary(): () => void {
  void refreshCanary().catch(() => undefined);
  return listen(CHANNEL, () => void refreshCanary().catch((e: unknown) => console.warn(`[cluster] canary switch: ${String(e)}`)));
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The notice a canary switched off answers a page with: plain HTML, no script, no style. */
export function canaryOffPage(production: string | null): string {
  const title = escapeHtml(t("server.cluster.canaryOffTitle"));
  const link = production
    ? `<p><a href="${escapeHtml(production)}">${escapeHtml(t("server.cluster.canaryOffLink", { url: production }))}</a></p>`
    : `<p>${escapeHtml(t("server.cluster.canaryOffNoLink"))}</p>`;
  return `<!doctype html><html lang="${escapeHtml(t("server.cluster.lang"))}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body><h1>${title}</h1><p>${escapeHtml(t("server.cluster.canaryOffText"))}</p>${link}</body></html>`;
}

/**
 * The gate in front of everything on a canary: while it is off, every path but CANARY_ALWAYS
 * answers 503 (JSON under /api, the notice elsewhere), with no cache.
 */
export function canaryGate(read: () => CanaryState = canaryState): MiddlewareHandler {
  return async (c, next) => {
    const now = read();
    if (now.on || CANARY_ALWAYS.has(c.req.path)) return next();
    c.header("Cache-Control", "no-store");
    c.header("Retry-After", "60");
    if (c.req.path.startsWith("/api/") || c.req.path === "/api") {
      return c.json({ error: t("server.cluster.canaryOffText"), production: now.production }, 503);
    }
    return c.html(canaryOffPage(now.production), 503);
  };
}
