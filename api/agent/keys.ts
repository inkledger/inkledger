// Agent keys (docs/work/agent-mcp.md): a key the native app keeps in the Keychain, one per
// server it links, so an agent can read the user's issues through /api/agent/v1 and, when the
// user allowed it when linking, write their issue work (scope work:write). Only its hash is kept. A key opens nothing once revoked, once its account is turned off, or while
// the account must set a new password (an admin's reset revokes them all: revokeAgentKeysOf).
import { randomBytes } from "node:crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { agentKeys, users, type User } from "@db/schema";
import { breakGlassOwner } from "../queries/accounts";
import { getDb } from "../queries/connection";
import { ssoEnforced } from "../sso/store";
import { sha256Hex } from "../lib/hash";

export const AGENT_KEY_PREFIX = "ikl_ag_";
const KEY_RE = /^Bearer (ikl_ag_[\w-]{40,64})$/;

/**
 * What a key may do: read always; write plans and resolutions (api/agent/work.ts) when allowed;
 * comment on issues and move them on their tracker, as the user (api/agent/issueWrite.ts), when allowed;
 * run the user's timers for the issues a session works on (api/agent/timers.ts) and ask to log time
 * for work already done (api/agent/worklogs.ts, approved in the app), when allowed.
 */
export const AGENT_SCOPES = ["read", "work:write", "issues:write", "timer:write"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** A key's scopes as stored (JSON text): the known ones, read always among them. */
export function scopesOf(text: string): AgentScope[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = [];
  }
  const given = Array.isArray(raw) ? raw : [];
  return AGENT_SCOPES.filter((s) => s === "read" || given.includes(s));
}

export const agentKeyHash = (key: string) => sha256Hex(key);
export const newAgentKey = () => `${AGENT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;

/** The key's owner, its row and scopes, if the key opens: not revoked, account on, no password change pending, and, while single sign-on is enforced, an account whose session would count too (api/context.ts). */
export async function agentKeyUser(authorization: string | null | undefined, now = Date.now()): Promise<{ user: User; keyId: number; scopes: AgentScope[] } | null> {
  const key = KEY_RE.exec(authorization ?? "")?.[1];
  if (!key) return null;
  const db = getDb();
  const [row] = await db
    .select({ id: agentKeys.id, scopes: agentKeys.scopes, user: users })
    .from(agentKeys)
    .innerJoin(users, eq(users.id, agentKeys.userId))
    .where(and(eq(agentKeys.keyHash, agentKeyHash(key)), isNull(agentKeys.revokedAt), isNull(users.disabledAt)))
    .limit(1);
  if (!row || row.user.mustChangePassword) return null;
  if (row.user.authSource === "local" && !breakGlassOwner(row.user) && (await ssoEnforced())) return null;
  // When it was last used, at most once a minute (Settings shows it).
  await db
    .update(agentKeys)
    .set({ lastUsedAt: new Date(now) })
    .where(and(eq(agentKeys.id, row.id), or(isNull(agentKeys.lastUsedAt), lt(agentKeys.lastUsedAt, new Date(now - 60_000)))));
  return { user: row.user, keyId: row.id, scopes: scopesOf(row.scopes) };
}

/** Every live key of the account stops (an admin reset its password). */
export async function revokeAgentKeysOf(userId: number): Promise<void> {
  await getDb()
    .update(agentKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(agentKeys.userId, userId), isNull(agentKeys.revokedAt)));
}
