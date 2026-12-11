// Agent keys (docs/work/agent-mcp.md): a read-only key the native app keeps in the Keychain,
// one per server it links, so an agent can read the user's issues through /api/agent/v1. Only
// its hash is kept. A key opens nothing once revoked, once its account is turned off, or while
// the account must set a new password (an admin's reset revokes them all: revokeAgentKeysOf).
import { randomBytes } from "node:crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { agentKeys, users, type User } from "@db/schema";
import { getDb } from "../queries/connection";
import { sha256Hex } from "../lib/hash";

export const AGENT_KEY_PREFIX = "ikl_ag_";
const KEY_RE = /^Bearer (ikl_ag_[\w-]{40,64})$/;

export const agentKeyHash = (key: string) => sha256Hex(key);
export const newAgentKey = () => `${AGENT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;

/** The key's owner and its row, if the key opens: not revoked, account on, no password change pending. */
export async function agentKeyUser(authorization: string | null | undefined, now = Date.now()): Promise<{ user: User; keyId: number } | null> {
  const key = KEY_RE.exec(authorization ?? "")?.[1];
  if (!key) return null;
  const db = getDb();
  const [row] = await db
    .select({ id: agentKeys.id, user: users })
    .from(agentKeys)
    .innerJoin(users, eq(users.id, agentKeys.userId))
    .where(and(eq(agentKeys.keyHash, agentKeyHash(key)), isNull(agentKeys.revokedAt), isNull(users.disabledAt)))
    .limit(1);
  if (!row || row.user.mustChangePassword) return null;
  // When it was last used, at most once a minute (Settings shows it).
  await db
    .update(agentKeys)
    .set({ lastUsedAt: new Date(now) })
    .where(and(eq(agentKeys.id, row.id), or(isNull(agentKeys.lastUsedAt), lt(agentKeys.lastUsedAt, new Date(now - 60_000)))));
  return { user: row.user, keyId: row.id };
}

/** Every live key of the account stops (an admin reset its password). */
export async function revokeAgentKeysOf(userId: number): Promise<void> {
  await getDb()
    .update(agentKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(agentKeys.userId, userId), isNull(agentKeys.revokedAt)));
}
