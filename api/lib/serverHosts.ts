import { z } from "zod";
import { serverHosts } from "@db/schema";
import { getDb } from "../queries/connection";
import { env, type ServerRole } from "./env";
import { getServerSetting, updateServerSetting } from "./serverSettings";
import { listen, notify, onReconnect } from "./pgListen";
import { t } from "@contracts/i18n";

/**
 * A name a phone on the Wi-Fi uses for this Mac: a Bonjour ".local" name or a
 * private IPv4 address. Never a public name: those come from the access settings.
 */
export const lanHostInput = z
  .string()
  .trim()
  .toLowerCase()
  .refine(
    (h) =>
      /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/.test(h) ||
      /^(10\.\d{1,3}|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}$/.test(h),
    { error: () => t("server.hosts.lanOnly") },
  );

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/** The Mac's name in a tailnet: "my-mac.tail1234.ts.net". */
export const tailscaleHostInput = z
  .string()
  .trim()
  .toLowerCase()
  .transform((h) => h.replace(/\.$/, ""))
  .refine((h) => new RegExp(`^${LABEL}\\.${LABEL}\\.ts\\.net$`).test(h), { error: () => t("server.hosts.tailscaleInvalid") });

/** A name on the user's own DNS pointing at this Mac ("ikl.casa", "ikl.ufficio.lan"). */
export const dnsHostInput = z
  .string()
  .trim()
  .toLowerCase()
  .transform((h) => h.replace(/\.$/, ""))
  .refine((h) => new RegExp(`^(${LABEL}\\.)+[a-z][a-z0-9-]{1,62}$`).test(h) && !h.endsWith(".ts.net"), { error: () => t("server.hosts.networkNameInvalid") });

/** How other devices reach this server (set from the app, Settings → Dispositivi). */
export type Access = {
  tailscaleHost: string | null;
  /** The https port Tailscale publishes this server on (same as its local port). */
  tailscalePort: number | null;
  customHosts: string[];
};
const ACCESS_KEY = "access";
const NO_ACCESS: Access = { tailscaleHost: null, tailscalePort: null, customHosts: [] };

/**
 * Read at most this long ago: another replica's change is told (ikl_hosts), and a notification
 * lost on the way (the listening connection down) costs at most this long.
 */
export const HOSTS_TTL_MS = 30_000;
const HOSTS_CHANNEL = "ikl_hosts";

let lanCache: { hosts: string[]; at: number } | null = null;
let accessCache: { access: Access; at: number } | null = null;

const fresh = <T extends { at: number }>(c: T | null, now: number): c is T => c !== null && now - c.at < HOSTS_TTL_MS;

/** Every replica forgets its copy (this one too): the next request reads the database. */
function dropCaches() {
  lanCache = null;
  accessCache = null;
}
const g = globalThis as { __iklHostsListening?: boolean };
if (!g.__iklHostsListening) {
  g.__iklHostsListening = true;
  listen(HOSTS_CHANNEL, dropCaches);
  onReconnect(dropCaches);
}
const changed = () => {
  dropCaches();
  notify(HOSTS_CHANNEL, "");
};

/** LAN names added at runtime by the desktop app's local sharing. */
export async function extraHosts(now = Date.now()): Promise<string[]> {
  if (!fresh(lanCache, now)) lanCache = { hosts: (await getDb().select({ host: serverHosts.host }).from(serverHosts)).map((r) => r.host), at: now };
  return lanCache.hosts;
}

export async function addHosts(hosts: string[]) {
  const db = getDb();
  for (const host of hosts) await db.insert(serverHosts).values({ host }).onConflictDoNothing();
  changed();
}

export async function getAccess(now = Date.now()): Promise<Access> {
  if (!fresh(accessCache, now)) accessCache = { access: { ...NO_ACCESS, ...(await getServerSetting<Partial<Access>>(ACCESS_KEY, {})) }, at: now };
  return accessCache.access;
}

export async function setAccess(patch: Partial<Access>): Promise<Access> {
  await updateServerSetting<Partial<Access>>(ACCESS_KEY, {}, (saved) => {
    const next = { ...NO_ACCESS, ...saved, ...patch };
    return { ...next, customHosts: [...new Set(next.customHosts)].sort() };
  });
  changed();
  return getAccess();
}

/** Tailscale names: from ALLOWED_HOSTS and from the app's settings. */
export async function tailnetHosts(): Promise<string[]> {
  const set = new Set(env.allowedHosts.filter((h) => h.endsWith(".ts.net")));
  const t = (await getAccess()).tailscaleHost;
  if (t) set.add(t);
  return [...set];
}

/**
 * Where a phone opens this server on the tailnet: "https://<name>[:port]".
 * The name set from the app carries its port; names from ALLOWED_HOSTS are
 * on the default one.
 */
export async function tailnetOrigins(): Promise<string[]> {
  const a = await getAccess();
  const withPort = (host: string, port: number | null) =>
    `https://${host}${port && port !== 443 ? `:${port}` : ""}`;
  return (await tailnetHosts()).map((h) =>
    withPort(h, h === a.tailscaleHost ? a.tailscalePort : null),
  );
}

/**
 * The name the AI runner calls a worker by (AI_RUNNER_CALLBACK_URL, e.g. http://inkledger-worker:47823):
 * a service name on the cluster's own network, never in ALLOWED_HOSTS, answered by the worker only.
 */
export function internalHosts(role: ServerRole = env.role, callbackUrl: string | null = env.aiRunnerCallbackUrl): string[] {
  if (role !== "worker" || !callbackUrl) return [];
  try {
    return [new URL(callbackUrl).hostname.toLowerCase()];
  } catch {
    return [];
  }
}

/** Hosts the server answers to now: ALLOWED_HOSTS plus the runtime ones ([] = any). */
export async function allowedHostsNow(): Promise<string[]> {
  if (env.allowedHosts.length === 0) return [];
  const a = await getAccess();
  return [...env.allowedHosts, ...internalHosts(), ...(await extraHosts()), ...(a.tailscaleHost ? [a.tailscaleHost] : []), ...a.customHosts];
}

/** After the database is replaced (a restore, a test's reset): every replica reads it again. */
export function resetServerHostsCache() {
  changed();
}
