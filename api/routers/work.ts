// Issue work's procedures (docs/work/issue-work.md): an issue's plans and resolutions, a page of
// them across issues, saving and changing them, what the team knows of an issue, and the teams'
// tags. Anyone signed in (protectedProcedure): what they see is decided per row (api/work/access.ts),
// an issue is the caller's own (their catalogue, never the tracker), and only an author changes a
// row, but for answering its questions (anyone who sees it). Every mutation writes its audit event
// here (permProcedure's middleware doesn't run): ids, keys and outcomes only, never a plan's words.
import { TRPCError } from "@trpc/server";
import type { WorkAnswersView, WorkIssueView, WorkItemView, WorkListPage, WorkReopened, WorkTagView, WorkTreeView } from "@contracts/work";
import { t as tr } from "@contracts/i18n";
import type { IssueWork } from "@db/schema";
import { createRouter, protectedProcedure } from "../middleware";
import { record, type AuditRequest } from "../lib/audit";
import { issueConnection } from "../providers/connections";
import { anchorOf, issueRowOf } from "../work/anchor";
import { getDb } from "../queries/connection";
import { addTag, answerQuestion, classify, issueWorkOf, listWork, move, remove, saveAssessment, saveResolution, savePlan, setIssue, tagsOf, update, visibleRow, type SideEffect, type WorkAnchor } from "../work/store";
import { workTree } from "../work/tree";
import { importInput, importWork } from "../work/import";
import { issueInfoView, planRefs, viewContext, workView, workViews } from "../work/view";
import { answersInput, answersOf } from "../work/answers";
import { answerQuestionInput, classifyInput, issueViewInput, itemInput, listInput, moveInput, removeInput, saveAssessmentInput, saveResolutionInput, savePlanInput, setIssueInput, tagAddInput, treeInput, updateInput } from "../work/schema";

/** The caller's own issue for a key, as work anchors it, else NOT_FOUND. */
export async function workAnchorOf(userId: number, input: { issueKey: string; connectionId?: number }): Promise<WorkAnchor> {
  const conn = await issueConnection(userId, input.issueKey, input.connectionId);
  const row = await issueRowOf(userId, conn.id, input.issueKey);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.issues.notFound") });
  return { ...anchorOf(conn, row.remoteId), issueKey: row.key };
}

/** What one row's view needs: the names it shows (author, askers, answerers), whether a resolution implements it. */
const ctxOf = (row: IssueWork, viewerId: number) => viewContext([row], [], viewerId);

const target = (row: Pick<IssueWork, "id" | "authorId">) => ({ type: "issueWork", id: row.id, ownerUserId: row.authorId });

/** Rows of someone else's changed on the way (superseded, restored, implemented, unlinked): an event each. */
async function recordEffects(ctx: AuditRequest, by: string, effects: readonly SideEffect[], userId: number): Promise<void> {
  for (const e of effects) {
    if (e.authorId === userId) continue;
    await record(ctx, "work.plan.status", { target: { type: "issueWork", id: e.id, ownerUserId: e.authorId }, after: { issueKey: e.issueKey, number: e.number, status: e.status, implemented: e.implemented, change: e.change, by } });
  }
}

export const workRouter = createRouter({
  /** An issue's work the caller may see, what the team knows of it, and where it stands. */
  issue: protectedProcedure.input(issueViewInput).query(async ({ ctx, input }): Promise<WorkIssueView> => {
    const anchor = await workAnchorOf(ctx.user.id, input);
    const { info, items, state, links } = await issueWorkOf(ctx.user.id, anchor, input.kinds);
    return { info: issueInfoView(anchor.issueKey, info), items: await workViews(items, ctx.user.id, { links }), state };
  }),

  /** A page of plans and resolutions across issues (visible ones only), and their authors for a selector. */
  list: protectedProcedure.input(listInput).query(async ({ ctx, input }): Promise<WorkListPage> => {
    const page = await listWork(ctx.user.id, input);
    const vc = await viewContext(page.rows, page.authorIds, ctx.user.id);
    const names = vc.names;
    return {
      items: page.rows.map((r) => workView(r, ctx.user.id, vc, { full: false })),
      nextCursor: page.nextCursor,
      authors: page.authorIds.map((id) => ({ id, name: names.get(id) ?? "" })).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }),

  /** Notes › Work's tree: every row the caller sees, grouped by issue, without plan text (api/work/tree.ts). */
  tree: protectedProcedure.input(treeInput).query(({ ctx, input }): Promise<WorkTreeView> => workTree(ctx.user.id, input?.kinds)),

  /** One plan or resolution the caller sees, in full (its author reads it even without the issue). */
  item: protectedProcedure.input(itemInput).query(async ({ ctx, input }): Promise<WorkItemView> => {
    const row = await visibleRow(getDb(), ctx.user.id, input.id);
    return workView(row, ctx.user.id, await ctxOf(row, ctx.user.id));
  }),

  /**
   * The answers to the questions of an issue's plans (or of one plan) the caller sees, for an agent
   * picking a plan up again: only those given after `since` or after the caller's latest plan when asked.
   */
  answers: protectedProcedure.input(answersInput).query(async ({ ctx, input }): Promise<WorkAnswersView> => {
    const anchor = input.issueKey !== undefined ? await workAnchorOf(ctx.user.id, { issueKey: input.issueKey, connectionId: input.connectionId }) : undefined;
    return answersOf(ctx.user.id, { anchor, planId: input.planId }, { since: input.since, sinceMyLastPlan: input.sinceMyLastPlan });
  }),

  /** A plan saved from the caller's Claude Code session: unchanged, updated, or created. */
  savePlan: protectedProcedure.input(savePlanInput).mutation(async ({ ctx, input }) => {
    const anchor = await workAnchorOf(ctx.user.id, input);
    const { issueKey, connectionId, ...plan } = input;
    void issueKey;
    void connectionId;
    const out = await savePlan(ctx.user.id, anchor, plan);
    await record(ctx, "work.savePlan", { target: target(out.row), after: { issueKey: anchor.issueKey, kind: "plan", number: out.row.number, outcome: out.outcome, status: out.row.status, ...(plan.mergedFrom ? { mergedFrom: plan.mergedFrom.length } : {}) } });
    return { outcome: out.outcome, item: workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id)) };
  }),

  /** One's own plan said to be the issue's new direction, or a revision of another plan of it. */
  classify: protectedProcedure.input(classifyInput).mutation(async ({ ctx, input }) => {
    const out = await classify(ctx.user.id, input.id, "revisionOf" in input ? { revisionOf: input.revisionOf } : { relation: "new" });
    await record(ctx, "work.classify", {
      target: target(out.row),
      after: { issueKey: out.row.issueKey, number: out.row.number, relation: out.row.relation, revisionOf: out.row.revisionOf, restored: out.effects.filter((e) => e.status !== "superseded").map((e) => e.id) },
    });
    await recordEffects(ctx, "work.classify", out.effects, ctx.user.id);
    return workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id));
  }),

  /** One's own plan or resolution: its topic, tags, summary, reason, sections, updates, or open questions (added, removed). */
  update: protectedProcedure.input(updateInput).mutation(async ({ ctx, input }) => {
    const { id, ...patch } = input;
    const out = await update(ctx.user.id, id, patch);
    await record(ctx, "work.update", { target: target(out.row), after: { issueKey: out.row.issueKey, number: out.row.number, fields: out.fields } });
    return workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id));
  }),

  /** A question on a plan or resolution the caller sees, answered (or opened again) by them: author or teammate. */
  answerQuestion: protectedProcedure.input(answerQuestionInput).mutation(async ({ ctx, input }) => {
    const out = await answerQuestion(ctx.user.id, input.id, input.questionId, input.answer);
    await record(ctx, "work.question.answer", { target: target(out.row), after: { issueKey: out.row.issueKey, number: out.row.number, questionId: input.questionId, answered: out.answered, outcome: out.outcome } });
    return { outcome: out.outcome, item: workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id)) };
  }),

  /** A resolution with its commits: of the given plan, else the one of the caller's that waits for it (store.ts planToResolve); the plan becomes done. */
  saveResolution: protectedProcedure.input(saveResolutionInput).mutation(async ({ ctx, input }) => {
    const anchor = await workAnchorOf(ctx.user.id, input);
    const out = await saveResolution(ctx.user.id, anchor, { planId: input.planId, commits: input.commits, sections: input.sections, keepOpen: input.keepOpen });
    await record(ctx, "work.saveResolution", {
      target: target(out.row),
      after: { issueKey: anchor.issueKey, number: out.row.number, outcome: out.outcome, planId: out.plan?.id ?? null, commits: input.commits.length, ...(input.keepOpen !== undefined ? { keepOpen: input.keepOpen.length } : {}) },
    });
    await recordEffects(ctx, "work.saveResolution", out.effects, ctx.user.id);
    return { outcome: out.outcome, item: workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id)) };
  }),

  /** An assessment of the issue in a batch (a triage): the caller's own of that batch rewritten, else created. */
  saveAssessment: protectedProcedure.input(saveAssessmentInput).mutation(async ({ ctx, input }) => {
    const anchor = await workAnchorOf(ctx.user.id, input);
    const out = await saveAssessment(ctx.user.id, anchor, { batch: input.batch, sections: input.sections, topic: input.topic, tags: input.tags, session: input.session });
    await record(ctx, "work.saveAssessment", {
      target: target(out.row),
      after: { issueKey: anchor.issueKey, number: out.row.number, outcome: out.outcome, batch: out.row.batch, verdict: input.sections.verdict, situation: input.sections.situation ?? null },
    });
    return { outcome: out.outcome, item: workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id)) };
  }),

  /** One's own plan or resolution moved to another issue the caller holds; `reopened`: the plans of the one it leaves open again without it. */
  move: protectedProcedure.input(moveInput).mutation(async ({ ctx, input }): Promise<WorkItemView & WorkReopened> => {
    const to = await workAnchorOf(ctx.user.id, input);
    const out = await move(ctx.user.id, input.id, to);
    await record(ctx, "work.move", { target: target(out.row), after: { from: out.from.issueKey, to: to.issueKey, number: out.row.number, detached: out.effects.length } });
    await recordEffects(ctx, "work.move", out.effects, ctx.user.id);
    return { ...workView(out.row, ctx.user.id, await ctxOf(out.row, ctx.user.id)), reopened: await planRefs(out.reopened, ctx.user.id) };
  }),

  /** One's own plan or resolution removed; `reopened` as for a move. */
  remove: protectedProcedure.input(removeInput).mutation(async ({ ctx, input }): Promise<{ removed: boolean } & WorkReopened> => {
    const out = await remove(ctx.user.id, input.id);
    await record(ctx, "work.remove", { target: target(out.row), after: { issueKey: out.row.issueKey, kind: out.row.kind, number: out.row.number, detached: out.effects.length } });
    await recordEffects(ctx, "work.remove", out.effects, ctx.user.id);
    return { removed: true, reopened: await planRefs(out.reopened, ctx.user.id) };
  }),

  /** What the team knows of an issue: its description, related issues, whether it was verified. */
  setIssue: protectedProcedure.input(setIssueInput).mutation(async ({ ctx, input }) => {
    const anchor = await workAnchorOf(ctx.user.id, input);
    const out = await setIssue(ctx.user.id, anchor, { description: input.description, related: input.related, verified: input.verified });
    await record(ctx, "work.setIssue", { target: { type: "issueWorkIssue", id: anchor.issueKey }, after: { issueKey: anchor.issueKey, fields: out.fields } });
    return issueInfoView(anchor.issueKey, out.row);
  }),

  /**
   * Plans and resolutions written elsewhere (a notes vault) imported on an issue the caller holds,
   * the caller their author: unchanged when already there, updated when they differ, else created.
   * An issue not in the caller's catalogue refuses the whole import.
   */
  import: protectedProcedure.input(importInput).mutation(async ({ ctx, input }) => {
    const anchor = await workAnchorOf(ctx.user.id, input).catch((e: unknown) => {
      if (e instanceof TRPCError && e.code === "NOT_FOUND") throw new TRPCError({ code: "NOT_FOUND", message: tr("server.work.importUnknownIssue", { key: input.issueKey }) });
      throw e;
    });
    const out = await importWork(ctx.user.id, anchor, input);
    await record(ctx, "work.import", { target: { type: "issueWorkIssue", id: anchor.issueKey }, after: { issueKey: anchor.issueKey, created: out.created, updated: out.updated, unchanged: out.unchanged, skipped: out.skipped, issue: out.issue } });
    return { issueKey: anchor.issueKey, ...out };
  }),

  tags: createRouter({
    /** The tag vocabularies of the caller's teams. */
    list: protectedProcedure.query(({ ctx }): Promise<WorkTagView[]> => tagsOf(ctx.user.id)),

    /** A tag added to (or its meaning changed in) one of the caller's teams. */
    add: protectedProcedure.input(tagAddInput).mutation(async ({ ctx, input }) => {
      const out = await addTag(ctx.user.id, input.teamId, input.tag, input.meaning);
      await record(ctx, "work.tags.add", { target: { type: "team", id: input.teamId }, after: { teamId: input.teamId, tag: input.tag, created: out.created } });
      return out;
    }),
  }),
});
