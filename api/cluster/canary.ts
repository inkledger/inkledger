// The canary's light switch (the Cluster page): off, the canary process keeps running and beating
// but serves no app. Every request but its health, readiness, version and metrics (and the switch
// itself) answers 503 with a link to production; it runs no background job anyway (api/roles.ts). It
// still applies the compatible migrations of its build when it starts, as any canary does. Changing
// what the canary runs stays with scripts/docker-update.mjs --cluster --canary: nothing here touches
// a container.
import type { MiddlewareHandler } from "hono";
import { t } from "@contracts/i18n";
import { CANARY_OFF_HEADER } from "@contracts/version";
import { env, publicUrl } from "../lib/env";
import { getServerSetting, setServerSetting } from "../lib/serverSettings";
import { listen, notify } from "../lib/pgListen";
import { closeAllStreams } from "../lib/userEvents";
import { productionUrls } from "./registry";

/** The server setting: the canary serves the app (true, the default) or only says where production is. */
export const CANARY_KEY = "canary.enabled";
/** Told to every process when the switch moves: the canary reads it at once, not at its next beat. */
const CHANNEL = "cluster_canary";

/** Paths a canary always answers: compose's and the deploy script's checks, the apps' version gate, Prometheus. */
export const CANARY_ALWAYS = new Set(["/api/health", "/api/ready", "/api/version", "/api/metrics"]);
/** The switch itself, so it can be turned back on through the canary too (the procedure checks manageServer). */
const SWITCH_PATH = "/api/trpc/cluster.setCanary";

export const canaryEnabled = (): Promise<boolean> => getServerSetting<boolean>(CANARY_KEY, true).then((v) => v !== false);

/** Sets the switch and tells every process. */
export async function setCanaryEnabled(enabled: boolean): Promise<void> {
  await setServerSetting(CANARY_KEY, enabled);
  notify(CHANNEL, enabled ? "on" : "off");
}

/** What the gate reads per request: kept in memory, refreshed on the beat and when told. */
export type CanaryState = { on: boolean; production: string | null };

// A canary starts closed: it serves nothing until it has read the switch (boot awaits the first read).
let state: CanaryState = { on: env.role !== "canary", production: null };
export const canaryState = (): CanaryState => state;

/** Production's first usable address among what its processes wrote (http or https only), or null. */
const firstUsable = (urls: readonly string[]): string | null => {
  for (const u of urls) {
    try {
      const ok = publicUrl(u);
      if (ok) return ok;
    } catch {
      // not a plain http(s) address: never linked to
    }
  }
  return null;
};

async function read(): Promise<CanaryState> {
  const [on, urls] = await Promise.all([canaryEnabled(), productionUrls()]);
  const wasOn = state.on;
  state = { on, production: firstUsable(urls) };
  // Switched off: open live streams end, so their pages ask again and land on the notice.
  if (wasOn && !on) closeAllStreams();
  return state;
}

// One read at a time, in order: an older read never lands after a newer one.
let chain: Promise<CanaryState> = Promise.resolve(state);

/** Reads the switch and production's address again (a database not reachable keeps what was known). */
export function refreshCanary(): Promise<CanaryState> {
  chain = chain.then(read, read);
  return chain;
}

/** The read under way, or the last one: what tests wait on after a change is told. */
export const canaryRead = (): Promise<CanaryState> => chain;

/** On a canary: the switch read whenever it moves (the beat reads it again too). */
export function watchCanary(): () => void {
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
 * The gate in front of everything on a canary: while it is off, every path but CANARY_ALWAYS and
 * the switch answers 503 (JSON under /api, the notice elsewhere), marked so an open page reloads
 * into the notice (src/providers/trpc.tsx), with no cache.
 */
export function canaryGate(now: () => CanaryState = canaryState): MiddlewareHandler {
  return async (c, next) => {
    const s = now();
    if (s.on || CANARY_ALWAYS.has(c.req.path) || (c.req.method === "POST" && c.req.path === SWITCH_PATH)) return next();
    c.header("Cache-Control", "no-store");
    c.header("Retry-After", "60");
    c.header(CANARY_OFF_HEADER, "1");
    if (c.req.path.startsWith("/api/") || c.req.path === "/api") {
      return c.json({ error: t("server.cluster.canaryOffText"), production: s.production }, 503);
    }
    return c.html(canaryOffPage(s.production), 503);
  };
}
