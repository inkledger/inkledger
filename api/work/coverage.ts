// How an issue's plans hang together (docs/work/issue-work.md): what each one revises
// (issue_work.revision_of), which ones a merged plan brings together (issue_work_merges), and which
// are covered: implemented by a resolution, or brought in by a covered plan that revises or merges
// them, however many steps away. A fact of the plan, the same for whoever asks (what a caller may be
// told of the other plans is api/work/view.ts's). Only plans of the same issue ever count.
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { issueWork, issueWorkMerges } from "@db/schema";
import { t } from "@contracts/i18n";
import type { getDb, Tx } from "../queries/connection";
import { xactLock } from "../queries/locks";
import type { Anchor } from "./anchor";

type Exec = ReturnType<typeof getDb> | Tx;

/** A plan as the links see it. */
export type PlanNode = { id: string; anchor: string; revisionOf: string | null };
/** The links between the plans of some issues, and the plans a resolution implements. */
export type PlanLinks = {
  plans: ReadonlyMap<string, PlanNode>;
  /** A merged plan's id → the plans it brings together */
  sources: ReadonlyMap<string, readonly string[]>;
  implemented: ReadonlySet<string>;
};

const anchorKey = (a: Anchor) => JSON.stringify([a.trackerType, a.trackerBase, a.remoteId]);

/** The links of every plan on these issues (everyone's), read at once. */
export async function planLinks(db: Exec, anchors: readonly Anchor[]): Promise<PlanLinks> {
  const wanted = new Set(anchors.map(anchorKey));
  if (wanted.size === 0) return { plans: new Map(), sources: new Map(), implemented: new Set() };
  const each = <K extends keyof Anchor>(k: K) => [...new Set(anchors.map((a) => a[k]))];
  // The three lists give every combination: the rows of other issues that slip in are dropped below.
  const there = and(inArray(issueWork.trackerType, each("trackerType")), inArray(issueWork.trackerBase, each("trackerBase")), inArray(issueWork.remoteId, each("remoteId"))) as SQL;
  const rows = await db
    .select({ id: issueWork.id, kind: issueWork.kind, revisionOf: issueWork.revisionOf, planId: issueWork.planId, trackerType: issueWork.trackerType, trackerBase: issueWork.trackerBase, remoteId: issueWork.remoteId })
    .from(issueWork)
    .where(and(there, inArray(issueWork.kind, ["plan", "resolution"])));
  const merges = await db
    .select({ planId: issueWorkMerges.planId, sourceId: issueWorkMerges.sourceId })
    .from(issueWorkMerges)
    .innerJoin(issueWork, eq(issueWork.id, issueWorkMerges.planId))
    .where(there);
  const plans = new Map<string, PlanNode>();
  const implemented = new Set<string>();
  for (const r of rows) {
    if (r.kind === "resolution") {
      if (r.planId) implemented.add(r.planId);
      continue;
    }
    const anchor = anchorKey(r);
    if (wanted.has(anchor)) plans.set(r.id, { id: r.id, anchor, revisionOf: r.revisionOf });
  }
  const sources = new Map<string, string[]>();
  for (const m of merges) {
    const list = sources.get(m.planId);
    if (list) list.push(m.sourceId);
    else sources.set(m.planId, [m.sourceId]);
  }
  return { plans, sources, implemented };
}

/** The plans `id` was made from: the one it revises and the ones it merges, on its own issue. */
function madeFrom(links: PlanLinks, id: string): string[] {
  const plan = links.plans.get(id);
  if (!plan) return [];
  return [...(plan.revisionOf ? [plan.revisionOf] : []), ...(links.sources.get(id) ?? [])].filter((x) => x !== id && links.plans.get(x)?.anchor === plan.anchor);
}

/**
 * The covered plans, each with the plan that brought it in (null: a resolution of its own implements
 * it). Breadth first from the implemented ones, each plan met once, so a circle ends.
 */
export function coveredPlans(links: PlanLinks): Map<string, string | null> {
  const covered = new Map<string, string | null>();
  for (const id of links.implemented) if (links.plans.has(id)) covered.set(id, null);
  // A Map read while it grows gives the entries added too.
  for (const id of covered.keys()) for (const from of madeFrom(links, id)) if (!covered.has(from)) covered.set(from, id);
  return covered;
}

/** The plans shown as covered: brought in by another, without a resolution of their own. */
export const broughtIn = (links: PlanLinks): string[] => [...coveredPlans(links)].flatMap(([id, by]) => (by === null ? [] : [id]));

/** Whether `id` is among what `from` was made from, however many steps away (or is `from`). */
export function reaches(links: PlanLinks, from: string, id: string): boolean {
  const seen = new Set([from]);
  for (const at of seen) {
    if (at === id) return true;
    for (const next of madeFrom(links, at)) seen.add(next);
  }
  return false;
}

/**
 * Holds the links of an issue's plans to the end of the transaction: changes to them, and what is
 * decided by reading them (the plan a resolution is of, a number), take turns, so neither closes a
 * circle the other can't see. Taken by every write but a row's own words and answers, after the
 * author's lock and before any row (api/queries/locks.ts).
 */
export const lockLinks = (tx: Tx, anchor: Anchor): Promise<void> => xactLock(tx, `work-links:${anchorKey(anchor)}`);

/** The plan is brought together with others by some plan (anyone's). */
export async function isMerged(tx: Exec, planId: string): Promise<boolean> {
  const [m] = await tx.select({ planId: issueWorkMerges.planId }).from(issueWorkMerges).where(eq(issueWorkMerges.sourceId, planId)).limit(1);
  return m !== undefined;
}

export const badMerge = () => new TRPCError({ code: "BAD_REQUEST", message: t("server.work.badMerge") });
