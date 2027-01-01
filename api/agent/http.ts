// What every agent API route shares (docs/work/agent-mcp.md): the key's owner found from the
// bearer key (401 when it doesn't open, 403 when it lacks the scope a route needs), the app's own
// procedures called as that owner (appRouter.createCaller, as the Outlook add-in does), and a
// refusal said with its own HTTP status in the user's words.
import type { Context } from "hono";
import type { z } from "zod";
import type { HttpBindings } from "@hono/node-server";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import type { User } from "@db/schema";
import { t } from "@contracts/i18n";
import { appRouter } from "../router";
import { ProviderError } from "../providers/core/errors";
import { providerTrpcError } from "../providers/trpc";
import { databaseGone } from "../queries/connection";
import { limiters } from "../ops/rateLimits";
import type { AuditRequest } from "../lib/audit";
import { agentKeyUser, type AgentScope } from "./keys";

export type C = Context<{ Bindings: HttpBindings }>;
export const AGENT_BASE = "/api/agent/v1";
/** A file to attach, its bytes as the body: api/boot.ts gives it an upload's limit. */
export const AGENT_ATTACHMENT_PATH = `${AGENT_BASE}/issue/attachment`;

const noStore = { "cache-control": "no-store" };
export const answer = (c: C, data: unknown, status: 200 | 400 = 200) => c.json(data as object, status, noStore);

/** A validation error's first issues as a sentence ("items.0.kind: Invalid option"), not a JSON dump. */
function issuesText(cause: unknown): string | null {
  const issues = cause && typeof cause === "object" && "issues" in cause && Array.isArray(cause.issues) ? (cause.issues as { path?: unknown[]; message?: string }[]) : null;
  if (!issues?.length) return null;
  return issues
    .slice(0, 3)
    .map((i) => (i.path?.length ? `${i.path.join(".")}: ` : "") + (i.message ?? ""))
    .join("; ");
}

/**
 * The error a call ended with, as an HTTP answer in the user's words. The database not answering is said as
 * such; `writing`: something may be written by then, so it isn't said to be safe to ask again. A fault nobody
 * put in words keeps its details (a query, its values) in the server's log.
 */
export function refused(c: C, e: unknown, writing = false): Response {
  if (databaseGone(e)) {
    console.error(e);
    return c.json({ error: t(writing ? "server.agent.databaseGoneWriting" : "server.agent.databaseGone") }, 503, noStore);
  }
  const err = e instanceof ProviderError ? providerTrpcError(e) : e;
  if (!(err instanceof TRPCError) || (err.code === "INTERNAL_SERVER_ERROR" && err.cause !== undefined && err.message === err.cause.message)) {
    console.error(e);
    return c.json({ error: t("server.internal.error") }, 500, noStore);
  }
  const message = (err.code === "BAD_REQUEST" && issuesText(err.cause)) || err.message;
  return c.json({ error: message }, getHTTPStatusCodeFromError(err) as 400, noStore);
}

/** A key that opens nothing: unknown, revoked, or its account's state says so. */
export function badKey(c: C): Response {
  c.header("WWW-Authenticate", 'Bearer realm="inkledger-agent"');
  return c.json({ error: t("server.agent.badKey") }, 401, noStore);
}

type Run = (user: User, keyId: number, scopes: AgentScope[]) => Promise<Response>;

/** What a key lacking a scope is told (link the server again and allow it). */
const NO_SCOPE = {
  read: "server.agent.noScope",
  "work:write": "server.agent.noScope",
  "issues:write": "server.agent.noIssuesScope",
  "timer:write": "server.agent.noTimerScope",
} as const satisfies Record<AgentScope, string>;

/**
 * Runs `fn` as the key's owner: 401 when the key doesn't open, 403 when it lacks the scope asked
 * (before anything is read of the request), then, for a write, the key's own write bucket (429).
 */
export function asOwner(c: C, fn: Run): Promise<Response>;
export function asOwner(c: C, need: AgentScope, fn: Run, o?: { bucket?: boolean }): Promise<Response>;
export async function asOwner(c: C, a: AgentScope | Run, b?: Run, o: { bucket?: boolean } = {}): Promise<Response> {
  const [need, fn] = typeof a === "function" ? [null, a] : [a, b];
  if (!fn) throw new Error("asOwner: no handler");
  const who = await agentKeyUser(c.req.header("authorization"));
  if (!who) return badKey(c);
  if (need && !who.scopes.includes(need)) return c.json({ error: t(NO_SCOPE[need]) }, 403, noStore);
  // Every write, of issue work or on a tracker, takes from the key's one write bucket (not a
  // timer heartbeat: a session renews its lease every half minute, a write it is not).
  if (need && need !== "read" && o.bucket !== false) {
    const wait = limiters().agentWrite.hit(`k:${who.keyId}`);
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return c.json({ error: t("server.rateLimit.tooMany", { count: wait }) }, 429, noStore);
    }
  }
  try {
    return await fn(who.user, who.keyId, who.scopes);
  } catch (e) {
    return refused(c, e, need !== null && need !== "read");
  }
}

/** The app's procedures as the key's owner; what they record says which key it was. */
export const callerFor = (c: C, user: User, keyId?: number) =>
  appRouter.createCaller({ req: c.req.raw, resHeaders: new Headers(), user, sessionId: null, remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress, agentKeyId: keyId });

/** A request's JSON object body, or null when it isn't one. */
export async function bodyOf(c: C): Promise<Record<string, unknown> | null> {
  const v: unknown = await c.req.json().catch(() => null);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export const badBody = (c: C) => c.json({ error: t("server.agent.badBody") }, 400, noStore);

/** A body or query that doesn't fit, as a 400 said in a sentence ("items.0.kind: Invalid option"). */
export const badInput = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);

/** Who made the request, as the audit log keeps it (the key's id among it, when one). */
export function agentWho(c: C, user: User, keyId: number): AuditRequest & { user: User; agentKeyId: number };
export function agentWho(c: C, user: User, keyId?: number): AuditRequest & { user: User; agentKeyId?: number };
export function agentWho(c: C, user: User, keyId?: number): AuditRequest & { user: User; agentKeyId?: number } {
  return {
    req: c.req.raw,
    remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress,
    user,
    ...(keyId !== undefined ? { agentKeyId: keyId } : {}),
  };
}

/** The issue's title, from what issues.get answers (a catalogue row or a live one). */
export function issueTitle(issue: unknown): string {
  const o = issue && typeof issue === "object" ? (issue as Record<string, unknown>) : {};
  const s = o.summary ?? o.title;
  return typeof s === "string" ? s.slice(0, 300) : "";
}
