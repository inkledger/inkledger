// Project scopes for issue planning (docs/work/ai-layer.md §4): where planning may run, and the
// paths never read. The server's defaults always apply on top of a scope's own globs; files
// that usually hold secrets are never read whatever the globs say (contracts/codeTools.ts).
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { aiProjectScopes, type AiProjectScope } from "@db/schema";
import type { AiScopeView } from "@contracts/aiPlanning";
import { parseStringList } from "../../lib/json";
import { getDb } from "../../queries/connection";

/** Never read, in every scope: environment files, keys and certificates, secret folders, and an agent's own settings. */
export const DENY_DEFAULTS: readonly string[] = [".env", ".env.*", "**/*.pem", "**/*.key", "**/secrets/**", "**/.ssh/**", ".claude/**", ".mcp.json", "**/id_rsa*", "**/id_ed25519*"];

/** A tracker, as a scope and an analysis name it. */
export type Tracker = { trackerType: string; trackerBase: string };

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

/** The scope of a tracker's project, if one is set. */
export async function scopeFor(tracker: Tracker, projectKey: string): Promise<AiProjectScope | null> {
  const [row] = await getDb()
    .select()
    .from(aiProjectScopes)
    .where(and(eq(aiProjectScopes.trackerType, tracker.trackerType), eq(aiProjectScopes.trackerBase, tracker.trackerBase), eq(aiProjectScopes.projectKey, projectKey)))
    .limit(1);
  return row ?? null;
}

/** The globs never read in a run (the defaults, then the scope's), once each, and their hash: a run keeps both. */
export function denySnapshot(scope: Pick<AiProjectScope, "denyGlobs"> | null): { globs: string[]; hash: string } {
  const globs = [...new Set([...DENY_DEFAULTS, ...(scope ? parseStringList(scope.denyGlobs) : [])])];
  return { globs, hash: createHash("sha256").update(JSON.stringify(globs)).digest("hex").slice(0, 32) };
}
