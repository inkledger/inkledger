// The folder of plans saved before it was recorded (docs/work/issue-links-and-plan-context.md): filled
// only where it is certain. A plan without a folder takes the repository its author's resolutions of it
// name (on the same issue, implementing it or after it and before their next plan), when exactly one; anything else stays empty (a guess
// would be worse than none). Run once by the data migrations (api/queries/dataMigrations.ts), and
// idempotent: a plan that has a folder is never touched again.
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { issueWork } from "@db/schema";
import { baseFolder, repoIdentity } from "@contracts/repo";
import type { Db } from "../queries/connection";
import { commitsOf } from "./view";

/** One repository named by commits' `repo` values, or null when they name none or several. */
export function onlyRepo(values: readonly string[]): { name: string; repo: string | null } | null {
  const named = new Map<string, string>();
  for (const v of values.map((x) => x.trim()).filter(Boolean)) named.set(repoIdentity(v) ?? baseFolder(v).toLowerCase(), v);
  if (named.size !== 1) return null;
  const [value] = [...named.values()];
  const name = baseFolder(value);
  return name ? { name, repo: repoIdentity(value) } : null;
}

/**
 * Fills what is certain; returns how many plans were looked at and how many got a folder. A plan's
 * resolutions are its author's on the same issue that implement it, or come after it and before
 * that author's next plan there.
 */
export async function backfillPlanFolders(db: Db): Promise<{ looked: number; filled: number }> {
  const plans = await db
    .select({ id: issueWork.id, trackerType: issueWork.trackerType, trackerBase: issueWork.trackerBase, remoteId: issueWork.remoteId, authorId: issueWork.authorId, createdAt: issueWork.createdAt })
    .from(issueWork)
    .where(and(eq(issueWork.kind, "plan"), isNull(issueWork.project), isNull(issueWork.repo), isNotNull(issueWork.authorId)));
  let filled = 0;
  for (const p of plans) {
    if (p.authorId === null) continue;
    const theirs = await db
      .select({ id: issueWork.id, kind: issueWork.kind, planId: issueWork.planId, commits: issueWork.commits, createdAt: issueWork.createdAt })
      .from(issueWork)
      .where(and(eq(issueWork.trackerType, p.trackerType), eq(issueWork.trackerBase, p.trackerBase), eq(issueWork.remoteId, p.remoteId), eq(issueWork.authorId, p.authorId)))
      .orderBy(asc(issueWork.createdAt));
    const next = theirs.find((r) => r.kind === "plan" && r.id !== p.id && r.createdAt > p.createdAt)?.createdAt;
    const mine = theirs.filter((r) => r.kind === "resolution" && (r.planId === p.id || (r.createdAt > p.createdAt && (!next || r.createdAt < next))));
    const found = onlyRepo(mine.flatMap((r) => commitsOf(r).map((c) => c.repo)));
    if (!found) continue;
    const done = await db
      .update(issueWork)
      .set({ project: found.name, repo: found.repo })
      .where(and(eq(issueWork.id, p.id), isNull(issueWork.project), isNull(issueWork.repo)))
      .returning({ id: issueWork.id });
    filled += done.length;
  }
  return { looked: plans.length, filled };
}
