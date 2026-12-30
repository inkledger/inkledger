// The global rate limits: every tRPC call, per signed-in account and per client
// address, generous enough that nobody working meets them, only a runaway script
// or a flood. In memory, per process: behind a sticky proxy each replica counts its
// own (docs/self-hosting.md). Single sign-on, SCIM and exports are security limits:
// counted by every replica together (api/lib/sharedLimiter.ts), as the sign-in,
// shared-link and licence-proof ones, which stay where they are, stricter.
import { TRPCError } from "@trpc/server";
import type { Context, MiddlewareHandler } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { createRateLimiter } from "../lib/security";
import { createSharedLimiter } from "../lib/sharedLimiter";
import { clientIp } from "../lib/session";
import { sha256Hex } from "../lib/hash";
import { t } from "@contracts/i18n";
import { opsConfig } from "./config";
import { noteLoginFailure } from "./metrics";

type Limits = typeof opsConfig.rateLimit;

export function makeLimiters(l: Limits = opsConfig.rateLimit) {
  return {
    user: createRateLimiter(l.perUser, l.windowMs, { name: "trpc_user" }),
    ip: createRateLimiter(l.perIp, l.windowMs, { name: "trpc_ip" }),
    /** Single sign-on starts and callbacks, per address. */
    sso: createSharedLimiter("sso", l.sso, l.windowMs),
    /** SCIM provisioning, per token (openBearerKey). */
    scim: createSharedLimiter("scim", l.scim, l.windowMs),
    /** The agent API (api/agent), per key (openBearerKey). */
    agent: createRateLimiter(l.agent, l.windowMs, { name: "agent" }),
    /** The agent API's readings of repositories, per person whatever key they use: a bucket of their own, so they never use up the others'. */
    agentCode: createRateLimiter(l.agentCode, l.windowMs, { name: "agent_code" }),
    /** The parts those come in, and, counted apart from them, those left (ops/routes.ts). */
    agentCodeParts: createRateLimiter(l.agentCodeParts, l.windowMs, { name: "agent_code_parts" }),
    /** The agent API's writes (api/agent/work.ts), per key: a bucket of their own, apart from its reads. */
    agentWrite: createRateLimiter(l.agentWrite, l.windowMs, { name: "agent_write" }),
    /** Exports (audit log, personal data), per account (exportWait). */
    export: createSharedLimiter("export", l.export, l.windowMs),
  };
}

const g = globalThis as { __iklLimiters?: ReturnType<typeof makeLimiters> };
/** One set per process (the dev server evaluates modules again on each change). */
export const limiters = () => (g.__iklLimiters ??= makeLimiters());

/** For an export route: seconds to wait, 0 when allowed. */
export const exportWait = (userId: number): Promise<number> => limiters().export.hit(`u:${userId}`);

type CallCtx = { user: { id: number } | null; req: Request; remoteAddress?: string; resHeaders: Headers };

/**
 * One tRPC call against the global limits: refused with TOO_MANY_REQUESTS (429,
 * Retry-After set) past either. A call whose address can't be told (no socket:
 * the tests' app.request) is limited by its account only, never all in one bucket.
 */
export function guardCall(ctx: CallCtx, o: { enabled?: boolean; set?: ReturnType<typeof makeLimiters> } = {}): void {
  if (!(o.enabled ?? opsConfig.rateLimit.enabled)) return;
  const set = o.set ?? limiters();
  const ip = ctx.remoteAddress ? clientIp(ctx.req, ctx.remoteAddress) : "unknown";
  const ipWait = ip !== "unknown" ? set.ip.hit(ip) : 0;
  const wait = ipWait > 0 ? ipWait : ctx.user ? set.user.hit(`u:${ctx.user.id}`) : 0;
  if (wait > 0) {
    ctx.resHeaders.set("Retry-After", String(wait));
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: t("server.rateLimit.tooMany", { count: wait }) });
  }
}

/** A sign-in refused (wrong credentials) or held back (too many attempts), for /api/metrics. */
export function noteSignIn(path: string, code: string | undefined): void {
  if (path !== "auth.login" || code === undefined) return;
  if (code === "UNAUTHORIZED") noteLoginFailure("refused");
  else if (code === "TOO_MANY_REQUESTS") noteLoginFailure("throttled");
}

/** A REST route limited by `key` (null: not limited); 429 with Retry-After past it. */
export function limitRoute(
  limiter: () => { hit(key: string): number | Promise<number> },
  key: (c: Context<{ Bindings: HttpBindings }>) => string | null | Promise<string | null>,
): MiddlewareHandler<{ Bindings: HttpBindings }> {
  return async (c, next) => {
    const k = await key(c);
    const wait = k ? await limiter().hit(k) : 0;
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return c.json({ error: t("server.rateLimit.tooMany", { count: wait }) }, 429);
    }
    await next();
  };
}

/** The address a REST request comes from, as the limits count it (null when unknown). */
export function addressOf(c: Context<{ Bindings: HttpBindings }>): string | null {
  const remote = (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress;
  return remote ? clientIp(c.req.raw, remote) : null;
}

/**
 * The key of a request that carries a bearer token: the token once `opens` knows it, else (unknown,
 * or it can't be told now) the address it comes from.
 */
export const openBearerKey =
  (opens: (authorization: string | undefined) => Promise<unknown>) =>
  async (c: Context<{ Bindings: HttpBindings }>): Promise<string | null> => {
    const token = bearerKey(c);
    if (!token) return addressOf(c);
    const known = await opens(c.req.header("authorization")).catch(() => null);
    return known ? token : (addressOf(c) ?? token);
  };

/** A bearer token as a limiter key (hashed: the token itself is never held). */
export function bearerKey(c: Context): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  return m ? `t:${sha256Hex(m[1]).slice(0, 32)}` : null;
}
