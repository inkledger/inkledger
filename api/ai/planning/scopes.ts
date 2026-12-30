// A tracker project's scope as Settings lists it: which repositories belong to it.
import type { AiProjectScope } from "@db/schema";
import type { AiScopeView } from "@contracts/aiPlanning";
import { parseStringList } from "../../lib/json";

export const scopeView = (s: AiProjectScope, repositoryIds: number[] = [], dataSourceIds: number[] = []): AiScopeView => ({
  id: s.id,
  trackerType: s.trackerType,
  trackerBase: s.trackerBase,
  projectKey: s.projectKey,
  denyGlobs: parseStringList(s.denyGlobs),
  addendum: s.addendum,
  linkedProjects: parseStringList(s.linkedProjects),
  repositoryIds,
  dataSourceIds,
  updatedAt: s.updatedAt.getTime(),
});
