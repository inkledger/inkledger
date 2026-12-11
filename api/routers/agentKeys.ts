// The user's agent keys (api/agent/keys.ts): listed and revoked in Settings › Agent access;
// made only by the native app when the user links a server to their coding agent.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { agentKeys } from "@db/schema";
import { t } from "@contracts/i18n";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { record } from "../lib/audit";
import { agentKeyHash, newAgentKey } from "../agent/keys";

const labelInput = z.string().trim().min(1).max(120);

export const agentKeysRouter = createRouter({
  /** Live keys first, then the revoked ones (kept so the list says when they stopped). */
  list: protectedProcedure.query(async ({ ctx }) =>
    getDb()
      .select({ id: agentKeys.id, label: agentKeys.label, createdAt: agentKeys.createdAt, lastUsedAt: agentKeys.lastUsedAt, revokedAt: agentKeys.revokedAt })
      .from(agentKeys)
      .where(eq(agentKeys.userId, ctx.user.id))
      .orderBy(desc(agentKeys.id))
      .limit(100)
      .then((rows) => [...rows.filter((r) => !r.revokedAt), ...rows.filter((r) => r.revokedAt)]),
  ),

  /**
   * A new key, shown this once. A live key with the same label (the same server linked again
   * from the same app) is revoked in the same transaction: linking again never piles keys up.
   */
  create: protectedProcedure.input(z.object({ label: labelInput })).mutation(async ({ ctx, input }) => {
    const key = newAgentKey();
    const row = await getDb().transaction(async (tx) => {
      await tx
        .update(agentKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(agentKeys.userId, ctx.user.id), eq(agentKeys.label, input.label), isNull(agentKeys.revokedAt)));
      const [made] = await tx.insert(agentKeys).values({ userId: ctx.user.id, keyHash: agentKeyHash(key), label: input.label }).returning({ id: agentKeys.id });
      return made;
    });
    await record(ctx, "agentKeys.create", { target: { type: "agentKey", id: row.id, ownerUserId: ctx.user.id }, after: { label: input.label } });
    return { id: row.id, key };
  }),

  revoke: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
    const [row] = await getDb()
      .update(agentKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(agentKeys.id, input.id), eq(agentKeys.userId, ctx.user.id), isNull(agentKeys.revokedAt)))
      .returning({ id: agentKeys.id, label: agentKeys.label });
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: t("server.agent.keyNotFound") });
    await record(ctx, "agentKeys.revoke", { target: { type: "agentKey", id: row.id, ownerUserId: ctx.user.id }, before: { label: row.label } });
    return { ok: true as const };
  }),
});
