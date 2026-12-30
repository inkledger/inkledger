// Repositories issue planning reads on the server (docs/work/ai-layer.md §4, batch 6): their SSH
// address, branch and deploy key (sealed, scope ai:repo:<id>), the scopes that read them, and what
// stops when one changes or goes. The host key is pinned and the repository fetched by the runner.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ACTIVE_STATUSES, type AiRepoStatus } from "@contracts/aiPlanning";
import { aiAnalyses, aiProjectScopes, aiRepositories, aiScopeRepositories, codeReads, codeRepositoryAccess, type AiRepository } from "@db/schema";
import { getDb, type Tx } from "../../queries/connection";
import { openFor, sealFor } from "../../lib/crypto";
import { finish, SERVER_PAY_MODES } from "../../ai/planning/store";
import { isCopyError, type CopiesRunner, type RepositoryView, type RepoState } from "@contracts/code";
import { accessByRepo, type RepoAccess } from "../access";
import { DENY_DEFAULTS, ownDenyOf, rulesOf } from "../deny";
import { folderNameOf, foldersFor } from "../tools";
import { ChangedMeanwhile, inOrder, lockedRepo, NO_COPY, sameIds } from "./row";
import type { DeployKey } from "./sshKey";
import type { SshAddress } from "./sshAddress";

export const repoScope = (id: number) => `ai:repo:${id}`;

const statusOf = (s: string): AiRepoStatus => (s === "ok" || s === "failed" || s === "hostKeyChanged" ? s : "new");

/** Another repository has this name, or the folder it makes. */
export class NameTaken extends Error {
  readonly folder: string | null;
  constructor(folder: string | null) {
    super("name taken");
    this.folder = folder;
  }
}

/** Where it is and how it is reached: what a try, a key or an edit was made for. */
const settingsOf = (r: AiRepository) => JSON.stringify([r.url, r.sourceVersion, r.branch, r.hostKey, r.hostKeyConfirmedAt?.getTime() ?? null, r.sealedPrivateKey, r.accessKind, r.accessUser, r.secretVersion]);

/** The repository held, still with the settings it was read with: an answer about others is not written on these. */
async function lockedAsRead(tx: Tx, read: AiRepository): Promise<AiRepository> {
  const now = await lockedRepo(tx, read.id);
  if (settingsOf(now) !== settingsOf(read)) throw new ChangedMeanwhile();
  return now;
}

/** How a repository stands, in one word. */
export function repoState(r: AiRepository, readers: RepoAccess, runner: CopiesRunner): RepoState {
  if (readers.roleIds.length + readers.teamIds.length === 0) return "unassigned";
  if (rulesOf(r) === null || r.copyError === "otherHistory") return "confirm";
  if (runner !== "ok") return "waitingRunner";
  if (r.copyError !== null) return r.readyCommit === null ? "failed" : "behind";
  return r.readyCommit === null ? "preparing" : "ready";
}

export function repoView(r: AiRepository, scopeIds: number[], readers: RepoAccess, runner: CopiesRunner): RepositoryView {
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
    state: repoState(r, readers, runner),
    sourceVersion: r.sourceVersion,
    denyGlobs: ownDenyOf(r),
    denyDefaults: [...DENY_DEFAULTS],
  };
}

/** Every repository, by name, with the scopes that read it. */
export async function repoViews(runner: CopiesRunner): Promise<RepositoryView[]> {
  const db = getDb();
  const [rows, links, readers] = await Promise.all([db.select().from(aiRepositories).orderBy(asc(aiRepositories.name)), db.select().from(aiScopeRepositories), accessByRepo()]);
  return rows.map((r) => repoView(r, links.filter((l) => l.repositoryId === r.id).map((l) => l.scopeId).sort((a, b) => a - b), readers.get(r.id) ?? { roleIds: [], teamIds: [] }, runner));
}

export async function repoById(id: number): Promise<AiRepository | null> {
  const [row] = await getDb().select().from(aiRepositories).where(eq(aiRepositories.id, id)).limit(1);
  return row ?? null;
}

/** A name no other repository has (case aside), whose folder is nobody else's: two would read as one. */
export async function assertFreeName(name: string, except?: number, db: Pick<Tx, "select"> = getDb()): Promise<void> {
  const others = (await db.select({ id: aiRepositories.id, name: aiRepositories.name }).from(aiRepositories)).filter((r) => r.id !== except);
  if (others.some((r) => r.name.toLowerCase() === name.toLowerCase())) throw new NameTaken(null);
  const folder = folderNameOf(name);
  if (others.some((r) => folderNameOf(r.name) === folder) || [...foldersFor(others).values()].includes(folder)) throw new NameTaken(folder);
}
/** Names are given one at a time: two at once could make the same folder. */
const namesHeld = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('code-repository-names'))`);

/** A new repository; its key sealed once its id is known. */
export async function createRepo(o: { name: string; address: SshAddress; branch: string | null; key: DeployKey; createdBy: number }): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    await namesHeld(tx);
    await assertFreeName(o.name, undefined, tx);
    const now = new Date();
    const [row] = await tx
      .insert(aiRepositories)
      .values({ name: o.name, url: o.address.url, host: o.address.host, port: o.address.port, branch: o.branch, sealedPrivateKey: "", publicKey: o.key.publicKey, keyFingerprint: o.key.fingerprint, createdBy: o.createdBy, createdAt: now, updatedAt: now })
      .returning();
    const [sealed] = await tx.update(aiRepositories).set({ sealedPrivateKey: sealFor(o.key.privateKey, repoScope(row.id)) }).where(eq(aiRepositories.id, row.id)).returning();
    return sealed;
  });
}

/**
 * The deploy key's private half, opened for one job of the runner; null when no key opens it. From the
 * row already read, never read again: a new key must not go to the address there was before.
 */
export function privateKeyOf(row: Pick<AiRepository, "id" | "sealedPrivateKey">): string | null {
  if (!row.sealedPrivateKey) return null;
  try {
    return openFor(row.sealedPrivateKey, repoScope(row.id));
  } catch {
    return null;
  }
}
export async function repoPrivateKey(id: number): Promise<string | null> {
  const row = await repoById(id);
  return row && privateKeyOf(row);
}

/** The scopes that read this repository. */
export async function scopesReading(repoId: number): Promise<number[]> {
  return (await getDb().select({ id: aiScopeRepositories.scopeId }).from(aiScopeRepositories).where(eq(aiScopeRepositories.repositoryId, repoId))).map((s) => s.id);
}

/** The server-run analyses under way on these scopes, stopped with `code`. */
export async function stopRunsOn(scopes: readonly number[], code: "repoGone" | "repoChanged"): Promise<number> {
  if (!scopes.length) return 0;
  const active = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(inArray(aiAnalyses.scopeId, [...scopes]), inArray(aiAnalyses.status, [...ACTIVE_STATUSES]), inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES])));
  let stopped = 0;
  for (const run of active) if (await finish(run, "cancelled", code)) stopped++;
  return stopped;
}

/** What an address leading to another project takes with it: who read the one before, the projects it was linked to, and the day's readings. What is left out stays: it never opens anything. */
async function anotherProject(tx: Tx, row: AiRepository) {
  await tx.delete(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, row.id));
  await tx.delete(aiScopeRepositories).where(eq(aiScopeRepositories.repositoryId, row.id));
  await tx.delete(codeReads).where(eq(codeReads.repositoryId, row.id));
  return { sourceVersion: row.sourceVersion + 1, acceptedCommit: null, readersUrl: null, lastCommit: null, lastFetchAt: null, ...NO_COPY };
}

/** Name, address, branch changed, if the settings are still the ones read: another address is another project, a new host forgets the pinned host key (to be confirmed again). */
export async function updateRepo(read: AiRepository, o: { name: string; address: SshAddress; branch: string | null }): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    if (o.name !== read.name) {
      await namesHeld(tx);
      await assertFreeName(o.name, read.id, tx);
    }
    const row = await lockedAsRead(tx, read);
    const moved = o.address.host !== row.host || o.address.port !== row.port;
    const [updated] = await tx
      .update(aiRepositories)
      .set({
        name: o.name,
        url: o.address.url,
        host: o.address.host,
        port: o.address.port,
        branch: o.branch,
        ...(moved ? { hostKey: null, hostKeyFingerprint: null, hostKeyConfirmedAt: null, hostKeyConfirmedBy: null, status: "new", errorCode: null } : {}),
        ...(o.address.url !== row.url ? await anotherProject(tx, row) : o.branch !== row.branch ? { lastCommit: null, lastFetchAt: null, ...NO_COPY } : {}),
        updatedAt: new Date(),
      })
      .where(eq(aiRepositories.id, row.id))
      .returning();
    return updated;
  });
}

/**
 * The branch has nothing in common with what was read before: still the same project, from `commit` on,
 * or another one at the same address, as if the address had changed. `seen`: what the question was asked about.
 */
export async function acceptHistory(id: number, o: { same: boolean; commit: string; seen: { url: string; sourceVersion: number } }): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    const row = await lockedRepo(tx, id);
    if (row.url !== o.seen.url || row.sourceVersion !== o.seen.sourceVersion || row.copyError !== "otherHistory") throw new ChangedMeanwhile();
    const [updated] = await tx
      .update(aiRepositories)
      .set({ ...(o.same ? { acceptedCommit: o.commit, copyError: null } : await anotherProject(tx, row)), updatedAt: new Date() })
      .where(eq(aiRepositories.id, id))
      .returning();
    return updated;
  });
}

/** A new deploy key: the old one stops working for us, so the repository waits to be tried again. */
export async function rotateRepoKey(read: AiRepository, key: DeployKey): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    await lockedAsRead(tx, read);
    const [row] = await tx
      .update(aiRepositories)
      .set({ sealedPrivateKey: sealFor(key.privateKey, repoScope(read.id)), publicKey: key.publicKey, keyFingerprint: key.fingerprint, status: "new", errorCode: null, updatedAt: new Date() })
      .where(eq(aiRepositories.id, read.id))
      .returning();
    return row;
  });
}

export async function deleteRepo(id: number): Promise<void> {
  await getDb().delete(aiRepositories).where(eq(aiRepositories.id, id));
}

/** A scope's repositories, set whole (only ones that exist). `seen`: the ones the window showed; others now, and nothing is written. */
export async function setScopeRepos(scopeId: number, repoIds: readonly number[], seen?: readonly number[]): Promise<number[]> {
  return getDb().transaction((tx) => setScopeReposIn(tx, scopeId, repoIds, seen));
}
/** The same, with what else is written of the scope. */
export async function setScopeReposIn(tx: Tx, scopeId: number, repoIds: readonly number[], seen?: readonly number[]): Promise<number[]> {
  await tx.select({ id: aiProjectScopes.id }).from(aiProjectScopes).where(eq(aiProjectScopes.id, scopeId)).for("update");
  const linked = (await tx.select({ id: aiScopeRepositories.repositoryId }).from(aiScopeRepositories).where(eq(aiScopeRepositories.scopeId, scopeId))).map((l) => l.id);
  if (seen && !sameIds(seen, linked)) throw new ChangedMeanwhile();
  // Held in one order, so an address changing meanwhile either clears these links or comes first.
  const wanted = repoIds.length ? (await tx.select({ id: aiRepositories.id }).from(aiRepositories).where(inArray(aiRepositories.id, inOrder(repoIds))).orderBy(asc(aiRepositories.id)).for("update")).map((r) => r.id) : [];
  await tx.delete(aiScopeRepositories).where(eq(aiScopeRepositories.scopeId, scopeId));
  if (wanted.length) await tx.insert(aiScopeRepositories).values(wanted.map((repositoryId) => ({ scopeId, repositoryId })));
  return wanted;
}

/** Every scope's repositories, by scope id. */
export async function reposByScope(): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  for (const l of await getDb().select().from(aiScopeRepositories).orderBy(asc(aiScopeRepositories.repositoryId))) out.set(l.scopeId, [...(out.get(l.scopeId) ?? []), l.repositoryId]);
  return out;
}

/**
 * The host key an administrator confirmed (after comparing its fingerprint with the host's): pinned, the
 * repository ready to be tried. `read`: the repository the key was shown for (only its id: as it is now).
 */
export async function pinHostKey(read: AiRepository | number, key: string, fingerprint: string, by: number, now = new Date()): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    const { id } = typeof read === "number" ? await lockedRepo(tx, read) : await lockedAsRead(tx, read);
    const [row] = await tx
      .update(aiRepositories)
      .set({ hostKey: key, hostKeyFingerprint: fingerprint, hostKeyConfirmedAt: now, hostKeyConfirmedBy: by, status: "new", errorCode: null, copyError: null, updatedAt: now })
      .where(eq(aiRepositories.id, id))
      .returning();
    return row;
  });
}

/**
 * What Try access found: the tip it read, or why not. A host that showed another key stays blocked until
 * an administrator confirms one: a try that went well since doesn't say which of the two is right.
 */
export async function noteRepoTest(read: AiRepository, answer: { ok: true; commit: string } | { ok: false; code: "hostKey" | "repoAuth" | "repoUnreachable" | "repoRef" }, now = new Date()): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    const was = await lockedAsRead(tx, read);
    const blocked = was.status === "hostKeyChanged";
    const [row] = await tx
      .update(aiRepositories)
      .set(
        answer.ok
          ? { ...(blocked ? {} : { status: "ok", errorCode: null }), lastCommit: answer.commit, lastFetchAt: now, updatedAt: now }
          : { status: blocked || answer.code === "hostKey" ? "hostKeyChanged" : "failed", errorCode: blocked ? "hostKey" : answer.code, updatedAt: now },
      )
      .where(eq(aiRepositories.id, read.id))
      .returning();
    return row;
  });
}
