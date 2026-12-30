// Transaction-scoped advisory locks: held until the transaction that took
// them ends. The keys are the ones each caller always used (never change one:
// a running server and a new one must take the same lock).
//
// When several are held at once, always in this order (never the reverse, or
// two requests can wait on each other): the write lease (writeLease.ts), then
// the outbox lock (sync/outboxLocks.ts), then the user's timer lock
// (routers/timers.ts), then a decision's row (decisions/store.ts).
//
// Issue work (api/work) has an order of its own and holds none of those: the author's lock on the issue
// (store.ts: one save of a plan, or of a resolution, at a time), then the links of that one issue
// (coverage.ts lockLinks: every write that adds, cuts or reads links to decide), then rows. Never the
// links of two issues: a move holds those of the issue it leaves.
import { sql } from "drizzle-orm";
import type { Db } from "./connection";

/** A transaction, or the database itself (a lock outside a transaction ends with its statement). */
type Executor = Pick<Db, "execute">;

/** Holds `key`, one 64-bit lock (hashtextextended(key, 0)). */
export async function xactLock(tx: Executor, key: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Holds `id` within the namespace `ns`, two 32-bit keys (hashtext(ns), id). */
export async function xactLockIn(tx: Executor, ns: string, id: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ns}), ${id})`);
}
