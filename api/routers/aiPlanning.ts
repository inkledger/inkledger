// Issue planning's procedures (docs/work/ai-layer.md §7, Appendix A): what the issue section
// reads, asking for an analysis or Re-analyse, cancelling one, and the server's Runs list.
// Everyone with useAi who sees the issue in their own catalogue reads its analyses; a run is
// asked and paid by the caller (their policy). Results are never put in the audit log.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { desc, eq, inArray } from "drizzle-orm";
import { aiAnalyses, connections, type AiAnalysis } from "@db/schema";
import { ACTIVE_STATUSES, PROGRESS_VIAS, type AiPlanningState, type AiRunView } from "@contracts/aiPlanning";
import type { AiRefusal } from "@contracts/ai";
import { t as tr, type MessageKey } from "@contracts/i18n";
import { createRouter, permProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { holds, userById, withAccess } from "../queries/accounts";
import { issueConnection } from "../providers/connections";
import { issueKeyInput } from "../lib/inputs";
import { aiAccessOf, aiGrantedTo, resolutionFor } from "../ai/registry";
import { anchorOf, analysisView, enqueue, finish, issueRowOf, QUEUE_CAP, requesterNames, runsOf, runView, SERVER_PAY_MODES, type EnqueueOutcome } from "../ai/planning/store";
import { scopeFor } from "../ai/planning/scopes";
import { kickPlanning } from "../ai/planning/worker";
import { claimLocal, completeLocal, localOutcomeSchema, renewLocal } from "../ai/planning/local";
import { commentAsRead, commentFlavor, planningComment, publishable, publishAnalysis } from "../ai/planning/publish";

const issueInput = z.strictObject({ issueKey: issueKeyInput, connectionId: z.number().int().positive().optional() });

const REFUSAL_TEXT: Partial<Record<AiRefusal, MessageKey>> = {
  off: "server.ai.off",
  notAllowed: "server.ai.notAllowed",
  noScope: "server.ai.noScope",
  noDesktop: "server.ai.noDesktop",
  noCredential: "server.ai.noCredential",
  noProvider: "server.ai.noProvider",
  budget: "server.ai.budget",
};

/** A refusal to plan, in words: no permission is FORBIDDEN, the rest "can't run now". */
function planningRefused(refusal: AiRefusal): TRPCError {
  if (refusal === "forbidden") return new TRPCError({ code: "FORBIDDEN", message: tr("server.auth.notAllowed") });
  return new TRPCError({ code: "PRECONDITION_FAILED", message: tr(REFUSAL_TEXT[refusal] ?? "server.ai.noProvider") });
}

const runGone = () => new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.runGone") });

/** The caller's own issue row and connection for a key, else NOT_FOUND. */
async function ownIssue(userId: number, input: z.infer<typeof issueInput>) {
  const conn = await issueConnection(userId, input.issueKey, input.connectionId);
  const row = await issueRowOf(userId, conn.id, input.issueKey);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.issues.notFound") });
  return { conn, row, anchor: anchorOf(conn, row.remoteId) };
}

/** What an asked run turned into, for the page; the worker looks when this server runs it. */
function asked(out: EnqueueOutcome) {
  if (out.kind === "refused") throw planningRefused(out.refusal);
  if (out.kind === "full") throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: tr("server.ai.queueFull", { count: QUEUE_CAP }) });
  if (out.kind === "queued" && SERVER_PAY_MODES.includes(out.run.payMode as never)) kickPlanning();
  return { id: out.run.id, outcome: out.kind };
}

/** Publishing needs issue planning in the caller's own AI settings, as asking for a run does. */
async function mayPublish(user: Parameters<typeof aiAccessOf>[0]): Promise<void> {
  // Publishing calls no model: with the switch off it stays as it was (the page draws nothing then).
  if (!(await aiGrantedTo(user, "planning"))) throw new TRPCError({ code: "FORBIDDEN", message: tr("server.ai.notAllowed") });
}

const isActive = (r: AiAnalysis) => (ACTIVE_STATUSES as readonly string[]).includes(r.status);

export const aiPlanningRouter = createRouter({
  /** The issue section: the current analysis, the run under way, the last problem, earlier versions. */
  get: permProcedure("useAi")
    .input(issueInput)
    .query(async ({ ctx, input }): Promise<AiPlanningState> => {
      const { row, anchor } = await ownIssue(ctx.user.id, input);
      const [access, can, scope, runs] = await Promise.all([aiAccessOf(ctx.user), resolutionFor(ctx.user, "planning"), scopeFor(anchor, row.projectKey), runsOf(anchor)]);
      const names = await requesterNames(runs);
      const done = runs.filter((r) => r.status === "done").sort((a, b) => (b.finishedAt?.getTime() ?? 0) - (a.finishedAt?.getTime() ?? 0) || b.id - a.id);
      const currentRun = done.find((r) => analysisView(r, names) !== null) ?? null;
      const current = currentRun ? analysisView(currentRun, names) : null;
      const active = runs.find(isActive);
      // A chat turn that ended without an answer says so in its chat, not here.
      const lastProblem = runs.find((r) => r.trigger !== "chat" && (r.status === "failed" || r.status === "cancelled") && (!currentRun || r.createdAt > currentRun.createdAt));
      const seenAt = currentRun?.sourceUpdatedAt?.getTime() ?? null;
      return {
        allowed: access.features.planning,
        can: can.ok ? { payMode: can.payMode } : { refusal: can.refusal },
        scoped: scope !== null,
        current,
        active: active ? runView(active, names) : null,
        lastProblem: lastProblem ? runView(lastProblem, names) : null,
        changedSince: current !== null && seenAt !== null && row.remoteUpdatedAt !== null && row.remoteUpdatedAt > seenAt,
        history: done.filter((r) => r !== currentRun).map((r) => ({ id: r.id, version: r.version, finishedAt: r.finishedAt?.getTime() ?? null })),
      };
    }),

  /** An analysis asked by hand; `force` (Re-analyse) runs again even when one is current. */
  analyse: permProcedure("useAi")
    .input(issueInput.extend({ force: z.boolean().default(false) }))
    .mutation(async ({ ctx, input }) => {
      const { conn, row } = await ownIssue(ctx.user.id, input);
      const out = await enqueue(ctx.user, conn, row, "manual", { force: input.force });
      const id = out.kind === "refused" || out.kind === "full" ? null : out.run.id;
      ctx.audit.set({ target: { type: "aiAnalysis", id: id ?? input.issueKey }, after: { issueKey: row.key, force: input.force, outcome: out.kind === "refused" ? out.refusal : out.kind, payMode: id === null || out.kind === "refused" || out.kind === "full" ? null : out.run.payMode } });
      return asked(out);
    }),

  /** A waiting or running analysis stopped: by whoever asked for it, or an administrator. */
  cancel: permProcedure("useAi")
    .input(z.strictObject({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, input.id)).limit(1);
      if (!run || !isActive(run) || (run.requestedBy !== ctx.user.id && !holds(ctx.user, "manageServer"))) throw runGone();
      const ended = await finish(run, "cancelled", null);
      if (!ended) throw runGone();
      ctx.audit.set({ target: { type: "aiAnalysis", id: run.id, ownerUserId: run.requestedBy ?? undefined }, after: { issueKey: run.issueKey, status: "cancelled" } });
      return { cancelled: true };
    }),

  /** The comment publishing the issue's current analysis would write, as its readers will see it: what the confirmation shows. */
  comment: permProcedure("useAi")
    .input(z.strictObject({ id: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      await mayPublish(ctx.user);
      const { issueKey, view, conn } = await publishable(ctx.user, input.id);
      const flavor = commentFlavor(conn);
      return { issueKey, preview: commentAsRead(planningComment(view, flavor), flavor) };
    }),

  /** The issue's current analysis written on its tracker as the caller's comment, once (docs/work/ai-layer.md §7). */
  publish: permProcedure("useAi")
    .input(z.strictObject({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await mayPublish(ctx.user);
      const out = await publishAnalysis(ctx.user, input.id);
      ctx.audit.set({ target: { type: "aiAnalysis", id: input.id, ownerUserId: out.requestedBy ?? undefined }, after: { issueKey: out.issueKey, version: out.version, commentId: out.commentId } });
      return { commentId: out.commentId, issueKey: out.issueKey, connectionId: out.connectionId };
    }),

  /** Any waiting or running analysis stopped by an administrator (Settings › AI › Runs), whatever their own AI access. */
  stop: permProcedure("manageServer")
    .input(z.strictObject({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, input.id)).limit(1);
      if (!run || !isActive(run) || !(await finish(run, "cancelled", null))) throw runGone();
      ctx.audit.set({ target: { type: "aiAnalysis", id: run.id, ownerUserId: run.requestedBy ?? undefined }, after: { issueKey: run.issueKey, status: "cancelled" } });
      return { cancelled: true };
    }),

  /**
   * The caller's desktop app takes their next waiting run (docs/work/ai-layer.md §5): asked on
   * events only (the page loads, a run is queued for them, the live connection comes back).
   */
  claim: permProcedure("useAi").mutation(({ ctx }) => claimLocal(ctx.user)),

  /**
   * The desktop still runs it: the claim holds 15 more minutes. NOT_FOUND once it no longer holds.
   * `progress`: its tool calls so far and the last file one touched, shown to the run's viewers.
   */
  renew: permProcedure("useAi")
    .input(
      z.strictObject({
        runId: z.number().int().positive(),
        generation: z.number().int().min(0),
        progress: z
          .strictObject({
            steps: z.number().int().min(0).max(1_000_000),
            last: z.strictObject({ via: z.enum(PROGRESS_VIAS), path: z.string().min(1).max(1000) }).nullable(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const leaseUntil = await renewLocal(ctx.user, input);
      if (leaseUntil === null) throw runGone();
      return { leaseUntil };
    }),

  /** A desktop run ended: its plan (checked here like any model's) or why not. */
  complete: permProcedure("useAi")
    .input(localOutcomeSchema)
    .mutation(async ({ ctx, input }) => {
      const answer = await completeLocal(ctx.user, input);
      if (!answer) throw runGone();
      return answer;
    }),

  /** The server's runs, newest first, without their results (Settings › AI › Runs). */
  runs: permProcedure("manageServer")
    .input(z.strictObject({ filter: z.enum(["all", "active", "failed"]).default("all") }))
    .query(async ({ input }): Promise<AiRunView[]> => {
      const where = input.filter === "active" ? inArray(aiAnalyses.status, [...ACTIVE_STATUSES]) : input.filter === "failed" ? inArray(aiAnalyses.status, ["failed", "cancelled"]) : undefined;
      const rows = await getDb().select().from(aiAnalyses).where(where).orderBy(desc(aiAnalyses.createdAt), desc(aiAnalyses.id)).limit(200);
      const names = await requesterNames(rows);
      return rows.map((r) => runView(r, names));
    }),

  /** A failed or cancelled run asked again, for the person who asked it and paid their way. */
  retry: permProcedure("manageServer")
    .input(z.strictObject({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, input.id)).limit(1);
      if (!run || (run.status !== "failed" && run.status !== "cancelled")) throw runGone();
      // A chat turn is asked again in its chat (it answers a message there), never as an analysis.
      if (run.trigger === "chat") throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.chatRetry") });
      const found = run.requestedBy === null ? undefined : await userById(run.requestedBy);
      const [conn] = run.connectionId === null ? [] : await getDb().select().from(connections).where(eq(connections.id, run.connectionId)).limit(1);
      if (!found || found.disabledAt || !conn || conn.archivedAt || conn.userId !== found.id) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.requesterGone") });
      const requester = await withAccess(found);
      const row = await issueRowOf(requester.id, conn.id, run.issueKey);
      if (!row) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.requesterGone") });
      const out = await enqueue(requester, conn, row, "manual", { force: true });
      ctx.audit.set({ target: { type: "aiAnalysis", id: run.id, ownerUserId: run.requestedBy ?? undefined }, after: { issueKey: run.issueKey, outcome: out.kind === "refused" ? out.refusal : out.kind } });
      return asked(out);
    }),
});
