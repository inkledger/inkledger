// The paths never read of a repository's copy (docs/work/reference-code.md): the server's defaults, and
// the repository's own globs. Those belong to the repository: the first time readers are chosen it takes
// the ones of every project it is linked to (access.ts), and from then on nothing done to a project or a
// link changes them, only an administrator here. None settled, or a list that can't be read, and nobody
// reads the repository: never taken for "nothing left out". Files that usually hold secrets are never
// read whatever these say (contracts/codeTools.ts).
import { eq } from "drizzle-orm";
import { aiProjectScopes, aiRepositories, aiScopeRepositories, type AiRepository } from "@db/schema";
import { getDb, type Tx } from "../queries/connection";
import type { SourceSeen } from "@contracts/code";
import { ChangedMeanwhile, lockedRepo, NO_COPY, sameSource } from "./repos/row";

/** Never read, anywhere: environment files, keys and certificates, secret folders, and an agent's own settings. */
export const DENY_DEFAULTS: readonly string[] = [".env", ".env.*", "**/*.pem", "**/*.key", "**/secrets/**", "**/.ssh/**", ".claude/**", ".mcp.json", "**/id_rsa*", "**/id_ed25519*"];

const listed = (globs: Iterable<string>): string[] => [...new Set(globs)].sort();

/** A stored list of globs, whole; null when any of it can't be read. */
function globsOf(text: string | null): string[] | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) && v.every((g): g is string => typeof g === "string") ? listed(v) : null;
  } catch {
    return null;
  }
}

/** The repository's own globs; null: none settled yet, or unreadable. */
export const ownDenyOf = (r: Pick<AiRepository, "denyGlobs">): string[] | null => globsOf(r.denyGlobs);

/**
 * Everything never read of a repository, or null: nobody reads it now. The one place that says so, for
 * who reads (read.ts) and for what the runner is told (sync.ts): its readers were chosen for the address
 * it has today, and what is left out is known.
 */
export function rulesOf(r: Pick<AiRepository, "denyGlobs" | "readersUrl" | "url">): string[] | null {
  const own = ownDenyOf(r);
  return own === null || r.readersUrl !== r.url ? null : listed([...DENY_DEFAULTS, ...own]);
}

/** A list of globs that is there and can't be read: nothing is settled on top of it. */
export class DenyUnreadable extends Error {}

/** What the repository leaves out once it has readers: its own globs, and those of the projects linked to it now. */
export async function settledDeny(tx: Tx, r: Pick<AiRepository, "id" | "denyGlobs">): Promise<string[]> {
  const own = r.denyGlobs === null ? [] : ownDenyOf(r);
  const linked = await tx.select({ globs: aiProjectScopes.denyGlobs }).from(aiScopeRepositories).innerJoin(aiProjectScopes, eq(aiProjectScopes.id, aiScopeRepositories.scopeId)).where(eq(aiScopeRepositories.repositoryId, r.id));
  const all = [own, ...linked.map((l) => globsOf(l.globs))];
  if (all.includes(null)) throw new DenyUnreadable(`the globs of repository ${r.id} can't be read`);
  return listed(all.flatMap((g) => g ?? []));
}

const same = (a: readonly string[] | null, b: readonly string[] | null) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The repository's own globs, set whole. `seen`: the ones the window showed (null: none); others now, and
 * nothing is written, nor when it leads elsewhere than `source`. Paths that would become readable are answered first, and written only when asked
 * again with exactly those as `removing`.
 */
export async function setDeny(id: number, o: { globs: readonly string[]; seen: readonly string[] | null; source: SourceSeen | null; removing: readonly string[] }): Promise<{ ok: true; added: string[]; removed: string[]; globs: string[] } | { ok: false; removed: string[] }> {
  return getDb().transaction(async (tx) => {
    const row = await lockedRepo(tx, id);
    const before = ownDenyOf(row);
    if (!sameSource(row, o.source) || !same(before, o.seen === null ? null : listed(o.seen))) throw new ChangedMeanwhile();
    const globs = listed(o.globs);
    const removed = (before ?? []).filter((g) => !globs.includes(g));
    const added = globs.filter((g) => !before?.includes(g));
    if (!same(removed, listed(o.removing))) return { ok: false, removed };
    if (before !== null && added.length + removed.length === 0) return { ok: true, added, removed, globs };
    // The copy there is was made by other rules: another is made before anything is read.
    await tx.update(aiRepositories).set({ denyGlobs: JSON.stringify(globs), ...NO_COPY, updatedAt: new Date() }).where(eq(aiRepositories.id, id));
    return { ok: true, added, removed, globs };
  });
}
