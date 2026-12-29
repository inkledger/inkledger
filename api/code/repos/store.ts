// Repositories issue planning reads on the server (docs/work/ai-layer.md §4, batch 6): their SSH
// address, branch and deploy key (sealed, scope ai:repo:<id>), the scopes that read them, and what
// stops when one changes or goes. The host key is pinned and the repository fetched by the runner.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ACTIVE_STATUSES, type AiRepositoryView, type AiRepoStatus } from "@contracts/aiPlanning";
import { aiAnalyses, aiRepositories, aiScopeRepositories, type AiRepository } from "@db/schema";
import { getDb } from "../../queries/connection";
import { openFor, sealFor } from "../../lib/crypto";
import { finish, SERVER_PAY_MODES } from "../../ai/planning/store";
import { isCopyError } from "@contracts/code";
import { accessByRepo, type RepoAccess } from "../access";
import type { DeployKey } from "./sshKey";
import type { SshAddress } from "./sshAddress";

export const repoScope = (id: number) => `ai:repo:${id}`;

const statusOf = (s: string): AiRepoStatus => (s === "ok" || s === "failed" || s === "hostKeyChanged" ? s : "new");

export function repoView(r: AiRepository, scopeIds: number[], readers: RepoAccess = { roleIds: [], teamIds: [] }): AiRepositoryView {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    host: r.host,
    port: r.port,
    branch: r.branch,
    publicKey: r.publicKey,
    keyFingerprint: r.keyFingerprint,
    hostKeyFingerprint: r.hostKeyFingerprint,
    hostKeyConfirmedAt: r.hostKeyConfirmedAt?.getTime() ?? null,
    status: statusOf(r.status),
    lastCommit: r.lastCommit,
    lastFetchAt: r.lastFetchAt?.getTime() ?? null,
    errorCode: r.errorCode,
    scopeIds,
    copy: { commit: r.readyCommit, committedAt: r.readyAt?.getTime() ?? null, branch: r.readyBranch, checkedAt: r.checkedAt?.getTime() ?? null, error: isCopyError(r.copyError) ? r.copyError : null },
    readers,
    updatedAt: r.updatedAt.getTime(),
  };
}

/** Every repository, by name, with the scopes that read it. */
export async function repoViews(): Promise<AiRepositoryView[]> {
  const db = getDb();
  const [rows, links, readers] = await Promise.all([db.select().from(aiRepositories).orderBy(asc(aiRepositories.name)), db.select().from(aiScopeRepositories), accessByRepo()]);
  return rows.map((r) => repoView(r, links.filter((l) => l.repositoryId === r.id).map((l) => l.scopeId).sort((a, b) => a - b), readers.get(r.id)));
}

export async function repoById(id: number): Promise<AiRepository | null> {
  const [row] = await getDb().select().from(aiRepositories).where(eq(aiRepositories.id, id)).limit(1);
  return row ?? null;
}

/** Whether another repository already has this name (case aside). */
export async function repoNameTaken(name: string, except?: number): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: aiRepositories.id })
    .from(aiRepositories)
    .where(sql`lower(${aiRepositories.name}) = lower(${name})${except === undefined ? sql`` : sql` AND ${aiRepositories.id} <> ${except}`}`)
    .limit(1);
  return Boolean(row);
}

/** A new repository; its key sealed once its id is known. */
export async function createRepo(o: { name: string; address: SshAddress; branch: string | null; key: DeployKey; createdBy: number }): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .insert(aiRepositories)
      .values({ name: o.name, url: o.address.url, host: o.address.host, port: o.address.port, branch: o.branch, sealedPrivateKey: "", publicKey: o.key.publicKey, keyFingerprint: o.key.fingerprint, createdBy: o.createdBy, createdAt: now, updatedAt: now })
      .returning();
    const [sealed] = await tx.update(aiRepositories).set({ sealedPrivateKey: sealFor(o.key.privateKey, repoScope(row.id)) }).where(eq(aiRepositories.id, row.id)).returning();
    return sealed;
  });
}

/** The deploy key's private half, opened for one job of the runner; null when no key opens it. */
export async function repoPrivateKey(id: number): Promise<string | null> {
  const row = await repoById(id);
  if (!row?.sealedPrivateKey) return null;
  try {
    return openFor(row.sealedPrivateKey, repoScope(id));
  } catch {
    return null;
  }
}

/** The server-run analyses under way on scopes that read this repository, stopped with `code`. */
export async function stopRunsReading(repoId: number, code: "repoGone" | "repoChanged"): Promise<number> {
  const scopes = (await getDb().select({ id: aiScopeRepositories.scopeId }).from(aiScopeRepositories).where(eq(aiScopeRepositories.repositoryId, repoId))).map((s) => s.id);
  if (!scopes.length) return 0;
  const active = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(inArray(aiAnalyses.scopeId, scopes), inArray(aiAnalyses.status, [...ACTIVE_STATUSES]), inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES])));
  let stopped = 0;
  for (const run of active) if (await finish(run, "cancelled", code)) stopped++;
  return stopped;
}

/** Name, address, branch changed; a new host forgets the pinned host key (to be confirmed again). */
export async function updateRepo(row: AiRepository, o: { name: string; address: SshAddress; branch: string | null }): Promise<AiRepository> {
  const moved = o.address.host !== row.host || o.address.port !== row.port;
  const [updated] = await getDb()
    .update(aiRepositories)
    .set({
      name: o.name,
      url: o.address.url,
      host: o.address.host,
      port: o.address.port,
      branch: o.branch,
      ...(moved ? { hostKey: null, hostKeyFingerprint: null, hostKeyConfirmedAt: null, hostKeyConfirmedBy: null, status: "new", errorCode: null } : {}),
      ...(o.address.url !== row.url || o.branch !== row.branch ? { lastCommit: null, lastFetchAt: null, readyCommit: null, readyAt: null, readyBranch: null, checkedAt: null, copyError: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(aiRepositories.id, row.id))
    .returning();
  return updated;
}

/** A new deploy key: the old one stops working for us, so the repository waits to be tried again. */
export async function rotateRepoKey(id: number, key: DeployKey): Promise<AiRepository> {
  const [row] = await getDb()
    .update(aiRepositories)
    .set({ sealedPrivateKey: sealFor(key.privateKey, repoScope(id)), publicKey: key.publicKey, keyFingerprint: key.fingerprint, status: "new", errorCode: null, updatedAt: new Date() })
    .where(eq(aiRepositories.id, id))
    .returning();
  return row;
}

export async function deleteRepo(id: number): Promise<void> {
  await getDb().delete(aiRepositories).where(eq(aiRepositories.id, id));
}

/** A scope's repositories, set whole (only ones that exist). */
export async function setScopeRepos(scopeId: number, repoIds: readonly number[]): Promise<number[]> {
  return getDb().transaction(async (tx) => {
    const wanted = repoIds.length ? (await tx.select({ id: aiRepositories.id }).from(aiRepositories).where(inArray(aiRepositories.id, [...new Set(repoIds)]))).map((r) => r.id) : [];
    await tx.delete(aiScopeRepositories).where(eq(aiScopeRepositories.scopeId, scopeId));
    if (wanted.length) await tx.insert(aiScopeRepositories).values(wanted.map((repositoryId) => ({ scopeId, repositoryId })));
    return wanted.sort((a, b) => a - b);
  });
}

/** Every scope's repositories, by scope id. */
export async function reposByScope(): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  for (const l of await getDb().select().from(aiScopeRepositories).orderBy(asc(aiScopeRepositories.repositoryId))) out.set(l.scopeId, [...(out.get(l.scopeId) ?? []), l.repositoryId]);
  return out;
}

/** The host key an administrator confirmed (after comparing its fingerprint with the host's): pinned, the repository ready to be tried. */
export async function pinHostKey(id: number, key: string, fingerprint: string, by: number, now = new Date()): Promise<AiRepository> {
  const [row] = await getDb()
    .update(aiRepositories)
    .set({ hostKey: key, hostKeyFingerprint: fingerprint, hostKeyConfirmedAt: now, hostKeyConfirmedBy: by, status: "new", errorCode: null, copyError: null, updatedAt: now })
    .where(eq(aiRepositories.id, id))
    .returning();
  return row;
}

/** What Try access found: the tip it read, or why not (a changed host key blocks runs until confirmed again). */
export async function noteRepoTest(id: number, answer: { ok: true; commit: string } | { ok: false; code: "hostKey" | "repoAuth" | "repoUnreachable" | "repoRef" }, now = new Date()): Promise<AiRepository> {
  const [row] = await getDb()
    .update(aiRepositories)
    .set(
      answer.ok
        ? { status: "ok", lastCommit: answer.commit, lastFetchAt: now, errorCode: null, updatedAt: now }
        : { status: answer.code === "hostKey" ? "hostKeyChanged" : "failed", errorCode: answer.code, updatedAt: now },
    )
    .where(eq(aiRepositories.id, id))
    .returning();
  return row;
}
