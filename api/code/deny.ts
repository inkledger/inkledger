// The paths never read of a repository's copy (docs/work/reference-code.md): the server's defaults, and
// the globs of every project it is linked to, together: a repository two projects share keeps out what
// either does. Files that usually hold secrets are never read whatever these say (contracts/codeTools.ts).
import { eq, inArray } from "drizzle-orm";
import { aiProjectScopes, aiScopeRepositories } from "@db/schema";
import { parseStringList } from "../lib/json";
import { getDb } from "../queries/connection";

/** Never read, anywhere: environment files, keys and certificates, secret folders, and an agent's own settings. */
export const DENY_DEFAULTS: readonly string[] = [".env", ".env.*", "**/*.pem", "**/*.key", "**/secrets/**", "**/.ssh/**", ".claude/**", ".mcp.json", "**/id_rsa*", "**/id_ed25519*"];

/** The globs never read of each of these repositories, once each, in one order. */
export async function denyOf(repositoryIds: readonly number[]): Promise<Map<number, string[]>> {
  const rows = repositoryIds.length
    ? await getDb()
        .select({ id: aiScopeRepositories.repositoryId, globs: aiProjectScopes.denyGlobs })
        .from(aiScopeRepositories)
        .innerJoin(aiProjectScopes, eq(aiProjectScopes.id, aiScopeRepositories.scopeId))
        .where(inArray(aiScopeRepositories.repositoryId, [...repositoryIds]))
    : [];
  return new Map(repositoryIds.map((id) => [id, [...new Set([...DENY_DEFAULTS, ...rows.filter((r) => r.id === id).flatMap((r) => parseStringList(r.globs))])].sort()]));
}
