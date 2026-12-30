// A repository's row while something is decided about it (docs/work/reference-code.md): held to the end
// of the transaction, and why nothing was written when it isn't what the window or the job had read.
import { eq } from "drizzle-orm";
import { aiRepositories, type AiRepository } from "@db/schema";
import type { SourceSeen } from "@contracts/code";
import type { Tx } from "../../queries/connection";

/** The settings changed since they were read (or shown): nothing was written. */
export class ChangedMeanwhile extends Error {}
/** The repository isn't there any more. */
export class RepoGone extends Error {}

/** No copy to read with today's settings: what the runner said was of others. */
export const NO_COPY = { readyCommit: null, readyAt: null, readyBranch: null, checkedAt: null, copyError: null } as const;

/** The repository, its row held to the end of the transaction. */
export async function lockedRepo(tx: Tx, id: number): Promise<AiRepository> {
  const [row] = await tx.select().from(aiRepositories).where(eq(aiRepositories.id, id)).for("update");
  if (!row) throw new RepoGone();
  return row;
}

/** Still the content the window was about: the address, the project it leads to, the branch. */
export const sameSource = (r: Pick<AiRepository, "url" | "sourceVersion" | "branch">, seen: SourceSeen | null | undefined): boolean =>
  !!seen && seen.url === r.url && seen.sourceVersion === r.sourceVersion && seen.branch === r.branch;

/** The same numbers, in whatever order. */
export const sameIds = (a: readonly number[], b: readonly number[]): boolean => inOrder(a).join() === inOrder(b).join();
export const inOrder = (ids: readonly number[]): number[] => [...new Set(ids)].sort((a, b) => a - b);
