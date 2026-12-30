// The projects whose code a repository holds (Settings › Repository): which are linked, which can be,
// and a save that changes the link alone.
import type { AiScopeCandidate, AiScopeView } from "@contracts/aiPlanning";

export type LinkTarget = { trackerType: string; trackerBase: string; projectKey: string; /** null: no catalogue holds it now */ projectName: string | null; /** What the server keeps of it; null: nothing yet */ scope: AiScopeView | null };
type Project = Pick<LinkTarget, "trackerType" | "trackerBase" | "projectKey">;
export const projectId = (p: Project) => `${p.trackerType}\n${p.trackerBase}\n${p.projectKey}`;

/** The projects linked to a repository, and the others there are to link (one unlinked is among them again). */
export function linkTargets(scopes: readonly AiScopeView[], candidates: readonly AiScopeCandidate[]): { linked: LinkTarget[]; free: LinkTarget[] } {
  const known = scopes.map((s): LinkTarget => ({ trackerType: s.trackerType, trackerBase: s.trackerBase, projectKey: s.projectKey, projectName: candidates.find(c => projectId(c) === projectId(s))?.projectName ?? null, scope: s }));
  const others = candidates.filter(c => !scopes.some(s => projectId(s) === projectId(c))).map((c): LinkTarget => ({ ...c, scope: null }));
  const isLinked = (p: LinkTarget) => (p.scope?.repositoryIds.length ?? 0) > 0;
  return { linked: known.filter(isLinked), free: [...known.filter(p => !isLinked(p)), ...others].sort((a, b) => a.projectKey.localeCompare(b.projectKey)) };
}

/** The save: the server writes a project whole, so its other settings go back as they were read. */
export const linkInput = (p: LinkTarget, repositoryIds: readonly number[]) => ({
  trackerType: p.trackerType,
  trackerBase: p.trackerBase,
  projectKey: p.projectKey,
  denyGlobs: p.scope?.denyGlobs ?? [],
  addendum: p.scope?.addendum ?? "",
  linkedProjects: p.scope?.linkedProjects ?? [],
  repositoryIds: [...repositoryIds],
  seen: { updatedAt: p.scope?.updatedAt ?? null, repositoryIds: p.scope?.repositoryIds ?? [] },
});
