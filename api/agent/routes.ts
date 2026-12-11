// What a coding agent reads (docs/work/agent-mcp.md): the user's issues, as the native app's MCP
// server asks for them with the user's agent key (api/agent/keys.ts). Read only, but for the key
// revoking itself (the app unlinking a server with no session at hand). Each route runs the
// app's own procedures as the key's owner (as the Outlook add-in does, api/mail/addin.ts), so
// the same checks, limits and tracker errors apply; a refusal is said with its own status.
import type { Context, Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { and, eq, isNull } from "drizzle-orm";
import { agentKeys, type User } from "@db/schema";
import { t } from "@contracts/i18n";
import { appRouter } from "../router";
import { getDb } from "../queries/connection";
import { liveConnections } from "../queries/liveConnections";
import { agentCopy } from "../issues/agentCopy";
import { issueKeyInput } from "../lib/inputs";
import { ProviderError } from "../providers/core/errors";
import { providerTrpcError } from "../providers/trpc";
import { record } from "../lib/audit";
import { agentKeyUser } from "./keys";

type C = Context<{ Bindings: HttpBindings }>;
export const AGENT_BASE = "/api/agent/v1";
/** Attachment links an agent asks for last this long (a revoked key doesn't stop a link already given). */
const LINK_MINUTES = 60;

const flag = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");

const listQuery = z.object({
  q: z.string().trim().max(500).optional().default(""),
  includeDone: flag,
  live: flag,
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
});

const issueQuery = z.object({
  key: issueKeyInput,
  connectionId: z.coerce.number().int().positive().optional(),
  attachments: z.enum(["names", "links"]).optional().default("names"),
});

const noStore = { "cache-control": "no-store" };
const answer = (c: C, data: unknown, status: 200 | 400 = 200) => c.json(data as object, status, noStore);

/** The error a procedure ended with, as an HTTP answer in the user's words. */
function refused(c: C, e: unknown): Response {
  const err = e instanceof ProviderError ? providerTrpcError(e) : e;
  if (!(err instanceof TRPCError)) throw e;
  return c.json({ error: err.message }, getHTTPStatusCodeFromError(err) as 400, noStore);
}

/** Runs `fn` as the key's owner; 401 when the key doesn't open. */
async function asOwner(c: C, fn: (user: User, keyId: number) => Promise<Response>): Promise<Response> {
  const who = await agentKeyUser(c.req.header("authorization"));
  if (!who) {
    c.header("WWW-Authenticate", 'Bearer realm="inkledger-agent"');
    return c.json({ error: t("server.agent.badKey") }, 401, noStore);
  }
  try {
    return await fn(who.user, who.keyId);
  } catch (e) {
    return refused(c, e);
  }
}

const callerFor = (c: C, user: User) =>
  appRouter.createCaller({ req: c.req.raw, resHeaders: new Headers(), user, sessionId: null, remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress });

const iso = (v: Date | number | null | undefined) => (v == null ? null : new Date(v).toISOString());

export function registerAgentRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** Who the key belongs to, and the trackers it reads. */
  app.get(`${AGENT_BASE}/me`, (c) =>
    asOwner(c, async (user) => {
      const conns = await liveConnections(user.id);
      return answer(c, {
        user: { username: user.username, displayName: user.displayName },
        connections: conns.map((k) => ({ id: k.id, type: k.type, label: k.label || k.displayName || k.type, status: k.status })),
      });
    }),
  );

  /**
   * Issues by the search language (contracts/query.ts). From the catalogue: by default the open
   * ones assigned to the user, unless the query says which states or whose; paged. Live (live=1):
   * asked of every tracker, at most 25 each, unpaged; the ones that failed are named.
   */
  app.get(`${AGENT_BASE}/issues`, (c) =>
    asOwner(c, async (user) => {
      const p = listQuery.safeParse(c.req.query());
      if (!p.success) return answer(c, { error: p.error.issues[0]?.message ?? "bad request" }, 400);
      const { q, includeDone, live, limit, page } = p.data;
      const caller = callerFor(c, user);
      if (live) {
        if (q.length < 2) return answer(c, { error: "live search needs a query of 2 characters or more" }, 400);
        const found = await caller.issues.search({ query: q.slice(0, 200) });
        return answer(c, {
          source: "live",
          issues: found.results.map((r) => ({ connectionId: r.connectionId, key: r.key, summary: r.summary, status: r.status, category: r.category, project: r.projectKey, assignee: r.assignee, url: r.url })),
          failed: found.failed.map((f) => ({ connectionId: f.connectionId, label: f.label, message: f.message })),
          unsupported: found.unsupported,
        });
      }
      const list = await caller.issues.list({ search: q, includeDone, page, pageSize: limit });
      return answer(c, {
        source: "catalogue",
        issues: list.issues.map((r) => ({
          connectionId: r.connectionId,
          key: r.key,
          summary: r.summary,
          status: r.status,
          category: r.category,
          type: r.issueType || null,
          priority: r.priority || null,
          project: r.projectKey,
          assignee: r.assigneeName ?? null,
          labels: r.labels,
          due: r.dueDate ?? null,
          updated: iso(r.remoteUpdatedAt),
          url: r.url,
        })),
        page: list.page,
        totalPages: list.totalPages,
        total: list.total,
        warnings: list.query.warnings,
        unsupported: list.query.unsupported,
      });
    }),
  );

  /**
   * One issue as Markdown (header, description, comments, attachments): attachments by name, or
   * as links through this server valid for an hour (attachments=links).
   */
  app.get(`${AGENT_BASE}/issue`, (c) =>
    asOwner(c, async (user) => {
      const p = issueQuery.safeParse(c.req.query());
      if (!p.success) return answer(c, { error: p.error.issues[0]?.message ?? "bad request" }, 400);
      const { key, connectionId, attachments } = p.data;
      // The same gate every procedure has (rate limits, password change): asked once through the caller.
      await callerFor(c, user).ping();
      const copy =
        attachments === "links"
          ? await agentCopy(user, key, { connectionId, origin: new URL(c.req.url).origin, minutes: LINK_MINUTES })
          : await agentCopy(user, key, { connectionId, attachments: "names" });
      return answer(c, { key, markdown: copy.markdown, ...(attachments === "links" ? { linksExpireAt: copy.expiresAt.toISOString() } : {}) });
    }),
  );

  /** The key revokes itself: what the app does when the user unlinks the server. */
  app.delete(`${AGENT_BASE}/key`, (c) =>
    asOwner(c, async (user, keyId) => {
      const [row] = await getDb()
        .update(agentKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(agentKeys.id, keyId), isNull(agentKeys.revokedAt)))
        .returning({ id: agentKeys.id, label: agentKeys.label });
      if (row) {
        await record(
          { req: c.req.raw, remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress, user },
          "agentKeys.revokeSelf",
          { target: { type: "agentKey", id: row.id, ownerUserId: user.id }, before: { label: row.label } },
        );
      }
      return answer(c, { ok: true });
    }),
  );
}
