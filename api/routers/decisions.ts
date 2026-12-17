import { z } from "zod";
import { createRouter, protectedProcedure } from "../middleware";
import { TRPCError } from "@trpc/server";
import { t as tr } from "@contracts/i18n";
import { and, eq } from "drizzle-orm";
import { timers } from "@db/schema";
import { askTimerLogIn, dismiss, listDecisions, patchDraft } from "../decisions/store";
import { issueKeyInput } from "../lib/inputs";
import { MAX_WORKLOG_SECONDS } from "@contracts/time";
import { issueConnection } from "../providers/connections";
import { act, epochOf, whoOf } from "./timers";
import { agentWriteRunner, approveAgentWrite, createEditOf, rejectAgentWrite } from "../agent/writeRequests";
import { worklogEditOf } from "../agent/worklogs";
import { createChange } from "../agent/createCheck";

const ref = { id: z.uuid(), revision: z.number().int().nonnegative() };

/**
 * The questions the app owes the user an answer to, the same on every page
 * and device: listed, their drafts typed live, answered once.
 */
export const decisionsRouter = createRouter({
  list: protectedProcedure.query(({ ctx }) => listDecisions(ctx.user.id)),

  patchDraft: protectedProcedure
    .input(z.object({ id: z.uuid(), fields: z.record(z.string().max(40), z.unknown()).refine((f) => JSON.stringify(f).length <= 16_000, "draft too large") }))
    .mutation(({ ctx, input }) => {
      const w = whoOf(ctx);
      return patchDraft(ctx.user.id, input.id, input.fields, { client: w.client, label: w.label });
    }),

  /** Ask again to log a stopped timer, on every page (the open question if there is one). */
  askTimerLog: protectedProcedure
    .input(z.object({ issueKey: issueKeyInput, connectionId: z.number().int().positive().optional() }))
    .mutation(async ({ ctx, input }) => {
      const w = whoOf(ctx);
      const conn = await issueConnection(ctx.user.id, input.issueKey, input.connectionId);
      return act(
        ctx.user.id,
        undefined,
        async (tx, decided) => {
          const [t] = await tx.select().from(timers).where(and(eq(timers.userId, ctx.user.id), eq(timers.connectionId, conn.id), eq(timers.issueKey, input.issueKey)));
          if (!t || t.state !== "paused") throw new TRPCError({ code: "CONFLICT", message: tr("server.decisions.notStopped", { key: input.issueKey }) });
          const d = await askTimerLogIn(tx, t, { client: w.client, label: w.label });
          decided(d);
          return { id: d.id, epoch: await epochOf(tx, ctx.user.id) };
        },
        w.client,
      );
    }),

  /**
   * An agent's write on a tracker, approved (the comment's text may be changed first): written
   * once, as the user, by the app's own procedure through the key that asked.
   */
  approveAgentWrite: protectedProcedure
    .input(
      z.object({
        ...ref,
        text: z.string().trim().min(1).max(10_000).optional(),
        /** A new issue's: its summary, its description (may be emptied), where and how it is classified */
        title: z.string().trim().min(1).max(500).optional(),
        description: z.string().max(10_000).optional(),
        create: createChange.optional(),
        /** Time to log (log_work): as left on the card, the comment may be emptied */
        worklog: z
          .object({ started: z.iso.datetime({ offset: true }), seconds: z.number().int().min(60).max(MAX_WORKLOG_SECONDS), comment: z.string().max(10_000) })
          .optional(),
        /** An agent's timer to start: from when (null: now), what happens to the timers running, and the epoch of what the card showed */
        timer: z
          .object({ from: z.iso.datetime({ offset: true }).nullable(), mode: z.enum(["switch", "alongside"]).optional(), seenEpoch: z.number().int().nonnegative() })
          .optional(),
        /** An agent's timer to stop: where it ends (else when it was asked) */
        stop: z.object({ end: z.iso.datetime({ offset: true }) }).optional(),
        /** A release version to add: its name as left on the card */
        version: z.object({ name: z.string().trim().min(1).max(255) }).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const w = whoOf(ctx);
      // Changed in the dialog: checked first, so a refusal leaves the request open.
      const create = input.create ? await createEditOf(ctx, input.id, input.create) : undefined;
      // Time to log: checked again as it will be logged (changed or not), so a refusal leaves it open.
      const worklog = await worklogEditOf(ctx.user, input.id, input.worklog);
      return approveAgentWrite(
        ctx,
        { id: input.id, revision: input.revision },
        { text: input.text, title: input.title, description: input.description, create, worklog, timer: input.timer, stop: input.stop, version: input.version },
        { client: w.client, label: w.label },
        agentWriteRunner(ctx),
      );
    }),

  /** An agent's write on a tracker, rejected: nothing is written. */
  rejectAgentWrite: protectedProcedure.input(z.object(ref)).mutation(({ ctx, input }) => {
    const w = whoOf(ctx);
    return rejectAgentWrite(ctx, input, { client: w.client, label: w.label });
  }),

  dismiss: protectedProcedure.input(z.object(ref)).mutation(async ({ ctx, input }) => {
    const w = whoOf(ctx);
    await dismiss(ctx.user.id, input, { client: w.client, label: w.label });
    return { ok: true };
  }),
});
