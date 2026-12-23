// HTTP to a tracker, for every provider: redirects followed by hand and
// re-checked (an automatic follow would let a site, or anyone answering in
// its place, bounce the server with credentials to internal addresses), and
// the read-only switch for test servers on a copied database.
import { lookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { Agent, Dispatcher1Wrapper, type Dispatcher } from "undici";
import { env } from "../../lib/env";
import { assertSafeUrl, isForbiddenAddress, isReservedHost, type Network } from "../../lib/security";
import { t } from "@contracts/i18n";
import { callSignal, currentCall } from "./context";
import { ProviderError, type ReadOnlyCause } from "./errors";

/** A response whose body nobody reads: released, so its connection goes back to the pool. */
export const discardBody = (res: Response): Promise<void> => res.body?.cancel().catch(() => undefined) ?? Promise.resolve();

/** Whether a call only reads (allowed on a read-only server) or may change something. */
export type Intent = "read" | "write";

/** GET and HEAD read; anything else writes unless the call says it only reads (a POST carrying a list of ids). */
export const intentOf = (method: string | undefined, declared?: Intent): Intent =>
  declared ?? (["GET", "HEAD"].includes((method ?? "GET").toUpperCase()) ? "read" : "write");

/** How many calls one step of an adapter has out at once (one per issue of a page, say): a burst of hundreds trips the service's rate limit. */
export const FAN_OUT = 4;

/** Redirects followed by hand (redirect: "manual"), each one re-validated. */
const MAX_REDIRECTS = 3;

/** The headers credentials ride in, across the providers: never sent on to another origin. */
const CREDENTIAL_HEADERS = ["Authorization", "Proxy-Authorization", "Cookie", "PRIVATE-TOKEN", "X-Api-Key", "X-Redmine-API-Key", "Shortcut-Token"];

/**
 * A next page named by the service (a Link header: data from the network), on the API's own
 * origin: as it is when it's there already; rebuilt there when it names another host but a
 * path under the API's own (a self-hosted server behind a proxy that doesn't say its public
 * name); null otherwise. The token never goes to another origin. `root` ("/api/v4"), when the
 * base ends with it: a path outside the base (a proxy that strips a prefix the server doesn't
 * know) keeps only what follows the root, put back under the base, as Gitea's pages are.
 */
export function onApiOrigin(url: string, apiBase: string, root?: string): string | null {
  const api = new URL(apiBase);
  const next = new URL(url);
  const base = api.pathname.replace(/\/+$/, "");
  const under = base !== "" && (next.pathname === base || next.pathname.startsWith(`${base}/`));
  if (under) return next.origin === api.origin ? url : `${api.origin}${next.pathname}${next.search}`;
  const at = root && base.endsWith(root) ? next.pathname.lastIndexOf(root) : -1;
  const rest = root && at >= 0 ? next.pathname.slice(at + root.length) : null;
  if (rest !== null && (rest === "" || rest.startsWith("/"))) return `${api.origin}${base}${rest}${next.search}`;
  return next.origin === api.origin ? url : null;
}

/** How long a tracker may stay silent: before its headers, and between two chunks of its body. */
export const AGENT_TIMEOUTS = {
  public: { headersTimeout: 120_000, bodyTimeout: 120_000 },
  // A self-hosted server (Jira Server and the like) may take minutes over a heavy search: undici's own default.
  private: { headersTimeout: 300_000, bodyTimeout: 300_000 },
} as const;

/**
 * Connections made only to addresses the network allows, checked when the
 * socket opens: a name that resolved to a public address for the check and
 * to an internal one for the call (DNS rebinding) never connects.
 *
 * Wrapped for Node's built-in fetch, which still drives a dispatcher with the
 * v1 handler callbacks (onConnect, onHeaders…): undici 8's Agent takes only the
 * v2 ones and fails every request ("invalid onRequestStart method") without it.
 */
function guardedAgent(network: Network): Agent {
  return new Agent({
    // Idle limits, not a total one: a server that sends no headers, or stops sending the body, is cut; a large body that keeps coming is not.
    ...AGENT_TIMEOUTS[network],
    // HTTP/1.1 as before undici 8 turned HTTP/2 on: an h2 answer has no status text, which the Jira client reports.
    allowH2: false,
    connect: {
      lookup: (host, options, done) => {
        lookup(host, { ...options, all: true }, (err, found: LookupAddress[]) => {
          if (err) return done(err, "", 0);
          const bad = found.find((a) => isForbiddenAddress(a.address, network));
          if (bad || found.length === 0) return done(Object.assign(new Error(`${host}: address not allowed`), { code: "EADDRNOTALLOWED" }), "", 0);
          if ((options as { all?: boolean }).all) return (done as unknown as (e: null, a: LookupAddress[]) => void)(null, found);
          done(null, found[0].address, found[0].family);
        });
      },
    },
  });
}
export const agents: Record<Network, Agent> = { public: guardedAgent("public"), private: guardedAgent("private") };
/** The guarded agents as the built-in fetch's dispatcher (see guardedAgent). */
export const dispatchers: Record<Network, Dispatcher> = { public: new Dispatcher1Wrapper(agents.public), private: new Dispatcher1Wrapper(agents.private) };

type SafeFetch = {
  /** The tracker's site: same-origin redirects keep the credential headers. */
  site: string;
  url: string;
  init: RequestInit;
  intent?: Intent;
  /** Follow a redirect to another https origin (without credentials), e.g. an attachment CDN. */
  allowCrossOrigin?: boolean;
  /** The provider's error for a refused call (read-only, redirect not allowed); a ProviderError by default. */
  fail?: (status: number, message: string) => Error;
  /** "private" only for a self-hosted tracker; a service on the internet never reaches private addresses. */
  network?: Network;
};

/** A refused call as a ProviderError: a write the read-only switch blocked is "readOnly", a redirect refused (502) "incompatible", anything else "invalid". */
const providerFail = (status: number, message: string): Error => new ProviderError(status === 403 ? "readOnly" : status === 502 ? "incompatible" : "invalid", message);

export async function safeFetch({ site, url, init, intent, allowCrossOrigin = false, fail = providerFail, network = "public" }: SafeFetch): Promise<Response> {
  const verb = (init.method ?? "GET").toUpperCase();
  // The server read-only (test servers), or this connection's adapter not verified and its writes not allowed yet.
  if ((env.readOnly || currentCall()?.readOnly) && intentOf(verb, intent) === "write") {
    // Marked, so the binding reports it as "readOnly" whatever error type the provider uses, and
    // says why in the tracker's own name (bind.ts): the server, or this connection's writes.
    const why: ReadOnlyCause = env.readOnly ? "server" : "connection";
    throw Object.assign(fail(403, `read-only (${why}): ${verb} blocked`), { providerKind: "readOnly" as const, readOnlyCause: why });
  }
  const origin = new URL(site).origin;
  // Marked: an answer outside the contract whatever the provider's error, never an outage to queue and retry nor a refusal.
  const redirectRefused = () => Object.assign(fail(502, t("server.jira.redirectNotAllowed")), { providerKind: "incompatible" as const });
  let target = url;
  // The call's cancellation and correlation id reach every request.
  const signal = callSignal(init.signal);
  const correlation = currentCall()?.correlationId;
  // Headers as given unless a correlation id is added (callers may inspect them).
  const headers = correlation ? new Headers(init.headers) : init.headers;
  if (correlation && headers instanceof Headers) headers.set("X-Request-Id", correlation);
  // Never the server's own neighbours. A name's address is checked by the agent when it connects; an address written out, here.
  const first = new URL(target).hostname.replace(/^\[|\]$/g, "");
  if (isReservedHost(first) || (isIP(first) !== 0 && isForbiddenAddress(first, network))) throw fail(400, t("server.url.hostNotAllowed", { host: first }));
  let req: RequestInit = { ...init, headers, redirect: "manual", ...(signal ? { signal } : {}), ...({ dispatcher: dispatchers[network] } as object) };
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetch(target, req);
    } catch (e) {
      // Refused by the agent: a forbidden address, not a network outage (nothing to queue).
      if ((e as { cause?: { code?: string } }).cause?.code === "EADDRNOTALLOWED") throw fail(400, t("server.url.hostNotAllowed", { host: new URL(target).hostname }));
      throw e;
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return res;
    await discardBody(res);
    if (hop >= MAX_REDIRECTS) throw redirectRefused();
    const next = new URL(location, target);
    const sameOrigin = next.origin === origin;
    if (!sameOrigin && !(allowCrossOrigin && next.protocol === "https:")) {
      throw redirectRefused();
    }
    try {
      await assertSafeUrl(next.toString(), { network: sameOrigin ? network : "public" });
    } catch {
      throw redirectRefused();
    }
    // 301/302 after a non-GET: a browser would go on as GET, whose answer would pass for the write's.
    const method = (req.method ?? "GET").toUpperCase();
    if ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD") throw redirectRefused();
    // 303 continues as GET without body.
    const toGet = res.status === 303;
    const hopHeaders = new Headers(req.headers);
    if (!sameOrigin) for (const h of CREDENTIAL_HEADERS) hopHeaders.delete(h);
    if (toGet) hopHeaders.delete("Content-Type");
    // Another origin was checked as public: it connects as public too (its name may resolve elsewhere by then).
    req = { ...req, headers: hopHeaders, ...(toGet ? { method: "GET", body: undefined } : {}), ...({ dispatcher: dispatchers[sameOrigin ? network : "public"] } as object) };
    target = next.toString();
  }
}

/**
 * The network a connection's calls may reach: "public" for the service's own cloud (it never answers from a private
 * address), "private" for a self-hosted server (it may be on the user's own network). `cloud`: the service's hosts,
 * "*.x" for those under x. An address that can't be read is public: the stricter one.
 */
export function networkFor(base: string, cloud: readonly string[]): Network {
  if (!URL.canParse(base)) return "public";
  const host = new URL(base).hostname.toLowerCase();
  return cloud.some((c) => (c.startsWith("*.") ? host.endsWith(c.slice(1)) : host === c)) ? "public" : "private";
}

/** A site address without the slashes that end it. */
export const trimTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** A path with its query, added to the one it already has: undefined and null left out, a list written `name[]=a&name[]=b`. */
export function withQuery(path: string, params: Record<string, string | number | boolean | readonly string[] | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "object") for (const item of v) q.append(`${k}[]`, item);
    else q.append(k, String(v));
  }
  const text = q.toString();
  return text ? `${path}${path.includes("?") ? "&" : "?"}${text}` : path;
}

/** The path of a link on a site, after the site's own sub-path ("/…"): null when the text is no link, or one elsewhere. */
export function pathUnderSite(text: string, webBase: string): string | null {
  try {
    const url = new URL(text.trim());
    const site = new URL(webBase);
    if (url.origin !== site.origin) return null;
    const prefix = site.pathname.replace(/\/+$/, "");
    return url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

/** 404 and 410: a record that is not there, or was deleted. */
export const GONE: readonly number[] = [404, 410];

type JsonCall = {
  site: string;
  url: string;
  /** Method, body and headers of this call; a body is sent as JSON unless these headers say otherwise. */
  init?: RequestInit;
  /** The headers every call carries (credentials, API version), after Accept. */
  headers: Record<string, string>;
  intent?: Intent;
  network?: Network;
  /** Statuses that mean "not there": answered null, the body released. */
  missing?: readonly number[];
  /** Statuses answered as they are though not ok (a 304 for what is known, for what is so already). */
  passed?: readonly number[];
  /** The provider's error for an answer that is not ok. */
  refused: (res: Response) => Promise<Error>;
};

/** One call to a JSON API: the answer when ok or `passed`, null for a `missing` status, the refusal thrown otherwise. */
export async function jsonCall({ site, url, init = {}, headers, intent, network, missing, passed, refused }: JsonCall): Promise<Response | null> {
  const res = await safeFetch({
    site,
    url,
    init: {
      ...init,
      headers: {
        Accept: "application/json",
        ...headers,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    },
    ...(intent ? { intent } : {}),
    ...(network ? { network } : {}),
  });
  if (missing?.includes(res.status)) {
    await discardBody(res);
    return null;
  }
  if (!res.ok && !passed?.includes(res.status)) throw await refused(res);
  return res;
}
