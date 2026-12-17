// The security rate limits every replica counts together (sign-in, single sign-on, SCIM, shared
// links, licence proofs, exports): a fixed window per key in the database (rate_limits), one upsert
// per hit. Keys are hashed (never an account name or an address in the table). The other limits
// (every tRPC call, the agent API, chats, the Desk, workspace) stay per replica: behind a sticky
// proxy a client meets at most N times its limit across N replicas (docs/self-hosting.md).
import { and, eq, lte, sql } from "drizzle-orm";
import { rateLimits } from "@db/schema";
import { getDb } from "../queries/connection";
import { noteRateLimited } from "../ops/metrics";
import { sha256Hex } from "./hash";
import { createRateLimiter } from "./security";

/** A limiter shared by the replicas: as createRateLimiter's, but every call asks the database. */
export type SharedLimiter = {
  readonly name: string;
  /** Seconds to wait when blocked, 0 when the hit is allowed. */
  hit(key: string, now?: number): Promise<number>;
  reset(key: string): Promise<void>;
};

/** A key as stored: hashed, the limiter's name in it (limiter names carry no colon). */
const stored = (name: string, key: string) => sha256Hex(`${name}:${key}`).slice(0, 40);

/**
 * `limit` hits per `windowMs` per key, counted by every replica. The database unreachable, the hit
 * is counted by this process alone (createRateLimiter): never let through unlimited.
 */
export function createSharedLimiter(name: string, limit: number, windowMs: number, o: { quiet?: boolean } = {}): SharedLimiter {
  const fallback = createRateLimiter(limit, windowMs, { name, quiet: o.quiet });
  return {
    name,
    async hit(key, now = Date.now()) {
      const k = stored(name, key);
      let row: { count: number; resetAt: Date } | undefined;
      try {
        // A window that ended starts again at 1; otherwise one more. One statement, whoever hits at once.
        [row] = await getDb()
          .insert(rateLimits)
          .values({ name, key: k, count: 1, resetAt: new Date(now + windowMs) })
          .onConflictDoUpdate({
            target: [rateLimits.name, rateLimits.key],
            set: {
              count: sql`CASE WHEN ${rateLimits.resetAt} <= ${now} THEN 1 ELSE ${rateLimits.count} + 1 END`,
              resetAt: sql`CASE WHEN ${rateLimits.resetAt} <= ${now} THEN excluded.reset_at ELSE ${rateLimits.resetAt} END`,
            },
          })
          .returning({ count: rateLimits.count, resetAt: rateLimits.resetAt });
      } catch (e) {
        console.warn(`[rate-limit] ${name}: counted in this process only (${e instanceof Error ? e.message : String(e)})`);
        return fallback.hit(key, now);
      }
      if (!row || row.count <= limit) return 0;
      // Every refused hit is counted (/api/metrics), as with the per-process limiter.
      if (!o.quiet) noteRateLimited(name);
      return Math.max(1, Math.ceil((row.resetAt.getTime() - now) / 1000));
    },
    async reset(key) {
      fallback.reset(key);
      await getDb()
        .delete(rateLimits)
        .where(and(eq(rateLimits.name, name), eq(rateLimits.key, stored(name, key))));
    },
  };
}

/** Windows that ended (the worker, every few minutes): the table holds only live counts. */
export async function purgeRateLimits(now = Date.now()): Promise<number> {
  const gone = await getDb().delete(rateLimits).where(lte(rateLimits.resetAt, new Date(now))).returning({ key: rateLimits.key });
  return gone.length;
}
