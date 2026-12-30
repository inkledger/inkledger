// Repositories issue planning reads on the server (docs/work/ai-layer.md §4, batch 6): their SSH
// or HTTPS address, branch and what reaches them, the scopes that read them, and what stops when one
// changes or goes. The only place that opens a deploy key (sealed, scope ai:repo:<id>), a token or a
// password (sealed with the host, port and user they are for, scope ai:repo-secret:<id>). The host key is pinned and the repository fetched by the runner.
import { createHash, randomBytes } from "node:crypto";
import { asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AiRepoStatus } from "@contracts/aiPlanning";
import { aiProjectScopes, aiRepositories, aiScopeRepositories, codeReads, codeRepositoryAccess, type AiRepository } from "@db/schema";
import { getDb, type Tx } from "../../queries/connection";
import { openFor, sealFor } from "../../lib/crypto";
import { isCopyError, type AccessKind, type CopiesRunner, type RepositoryView, type RepoState, type SourceSeen } from "@contracts/code";
import { accessByRepo, type RepoAccess } from "../access";
import { DENY_DEFAULTS, ownDenyOf, rulesOf } from "../deny";
import { folderNameOf, foldersFor } from "../tools";
import { ChangedMeanwhile, inOrder, lockedRepo, NO_COPY, RepoGone, sameIds, sameSource } from "./row";
import { certificatesOf } from "./caCertificate";
import type { DeployKey } from "./sshKey";

export const repoScope = (id: number) => `ai:repo:${id}`;
const secretScope = (id: number) => `ai:repo-secret:${id}`;

export type RepoAddress = { url: string; host: string; port: number };
/** A token or a password, and the account it is of. */
export type HttpsSecret = { kind: Exclude<AccessKind, "ssh">; user: string; secret: string };
export type RepoAccessSecret = DeployKey | HttpsSecret;
const isHttps = (a: RepoAccessSecret): a is HttpsSecret => "secret" in a;
const kindOf = (r: Pick<AiRepository, "accessKind">): AccessKind => (r.accessKind === "token" || r.accessKind === "password" ? r.accessKind : "ssh");
const httpsUrl = (url: string) => url.startsWith("https://");

/** The address and what reaches it don't go together ("access"), or the secret kept is for another host, port or certificate authority ("secret"): nothing was written. */
export class AccessRefused extends Error {
  readonly problem: "access" | "secret";
  constructor(problem: "access" | "secret") {
    super(`access refused: ${problem}`);
    this.problem = problem;
  }
}
/** Other repositories use this key too, and nobody said whether it is replaced for them. */
export class KeyShared extends Error {
  readonly by: { id: number; name: string }[];
  constructor(by: { id: number; name: string }[]) {
    super("key shared");
    this.by = by;
  }
}

/** What reaches a repository, as its row keeps it: one way, nothing left of the other. */
function accessColumns(id: number, at: Pick<RepoAddress, "host" | "port">, a: RepoAccessSecret) {
  const secretVersion = randomBytes(12).toString("base64url");
  return isHttps(a)
    ? {
        accessKind: a.kind, accessUser: a.user, secretVersion,
        sealedSecret: sealFor(JSON.stringify({ host: at.host, port: at.port, user: a.user, secret: a.secret }), secretScope(id)),
        // An older server finds no key and no host key: it stops before sending anything.
        sealedPrivateKey: "", publicKey: "", keyFingerprint: "", hostKey: null, hostKeyFingerprint: null, hostKeyConfirmedAt: null, hostKeyConfirmedBy: null,
      }
    : { accessKind: "ssh", accessUser: null, secretVersion, sealedSecret: null, sealedPrivateKey: sealFor(a.privateKey, repoScope(id)), publicKey: a.publicKey, keyFingerprint: a.fingerprint };
}

/** What reaches a repository, opened. */
export type OpenedAccess = { hostKey: string; privateKey: string } | { https: { user: string; secret: string; ca: string | null } };
const sealedFor = z.object({ host: z.string(), port: z.number(), user: z.string(), secret: z.string().min(1) });

/**
 * What reaches a repository, opened for one job of the runner, or why not. From the row already read,
 * never read again: a new secret must not go to the address there was before. A token or a password goes
 * only to the host, port and user it was given for: any other on the row (an older server changes the
 * address without knowing of it), and nothing is sent.
 */
export function openAccess(row: AiRepository): { ok: true; access: OpenedAccess } | { ok: false; error: "hostKeyMissing" | "hostKey" | "keyUnreadable" | "secretMoved" } {
  if (kindOf(row) === "ssh") {
    if (httpsUrl(row.url)) return { ok: false, error: "secretMoved" };
    if (!row.hostKey) return { ok: false, error: "hostKeyMissing" };
    if (row.status === "hostKeyChanged") return { ok: false, error: "hostKey" };
    const privateKey = privateKeyOf(row);
    return privateKey ? { ok: true, access: { hostKey: row.hostKey, privateKey } } : { ok: false, error: "keyUnreadable" };
  }
  if (!httpsUrl(row.url)) return { ok: false, error: "secretMoved" };
  let kept: z.infer<typeof sealedFor>;
  try {
    kept = sealedFor.parse(JSON.parse(openFor(row.sealedSecret ?? "", secretScope(row.id))));
  } catch {
    return { ok: false, error: "keyUnreadable" };
  }
  if (kept.host !== row.host || kept.port !== row.port || kept.user !== row.accessUser) return { ok: false, error: "secretMoved" };
  return { ok: true, access: { https: { user: kept.user, secret: kept.secret, ca: row.caCertificate } } };
}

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
const settingsOf = (r: AiRepository) => JSON.stringify([r.url, r.sourceVersion, r.branch, r.hostKey, r.hostKeyConfirmedAt?.getTime() ?? null, r.sealedPrivateKey, r.accessKind, r.accessUser, r.secretVersion, r.caCertificate]);

/**
 * A repository as a window shows it, in short: its settings, its name, and what goes with it when its
 * address changes or it is removed (who reads it, the projects linked). Not how its copy stands.
 */
const markOf = (r: AiRepository, readers: RepoAccess, scopeIds: readonly number[]): string =>
  createHash("sha256").update(JSON.stringify([r.name, settingsOf(r), inOrder(readers.roleIds), inOrder(readers.teamIds), inOrder(scopeIds)])).digest("base64url").slice(0, 24);

/** The same, of a row just read, from what the database has now. */
export async function markNow(r: AiRepository, db: Pick<Tx, "select"> = getDb()): Promise<string> {
  const readers = await db.select().from(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, r.id));
  const links = await db.select({ id: aiScopeRepositories.scopeId }).from(aiScopeRepositories).where(eq(aiScopeRepositories.repositoryId, r.id));
  return markOf(r, { roleIds: readers.flatMap((a) => a.roleId ?? []), teamIds: readers.flatMap((a) => a.teamId ?? []) }, links.map((l) => l.id));
}
/** Written only by who saw the repository there is: `seen` is the mark of the one their window showed (none: a page from before 0.3.7). */
export async function assertSeen(r: AiRepository, seen: string | undefined, db?: Pick<Tx, "select">): Promise<void> {
  if (seen !== (await markNow(r, db))) throw new ChangedMeanwhile();
}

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
    accessKind: kindOf(r),
    accessUser: r.accessUser,
    certificates: certificatesOf(r.caCertificate),
    sourceVersion: r.sourceVersion,
    mark: markOf(r, readers, scopeIds),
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

/** A new repository; what reaches it sealed once its id is known. */
export async function createRepo(o: { name: string; address: RepoAddress; branch: string | null; key: RepoAccessSecret; ca?: string | null; createdBy: number }): Promise<AiRepository> {
  if (isHttps(o.key) !== httpsUrl(o.address.url)) throw new AccessRefused("access");
  return getDb().transaction(async (tx) => {
    await namesHeld(tx);
    await assertFreeName(o.name, undefined, tx);
    const now = new Date();
    const [row] = await tx
      .insert(aiRepositories)
      .values({ name: o.name, url: o.address.url, host: o.address.host, port: o.address.port, branch: o.branch, sealedPrivateKey: "", publicKey: "", keyFingerprint: "", caCertificate: isHttps(o.key) ? (o.ca ?? null) : null, createdBy: o.createdBy, createdAt: now, updatedAt: now })
      .returning();
    const [sealed] = await tx.update(aiRepositories).set(accessColumns(row.id, o.address, o.key)).where(eq(aiRepositories.id, row.id)).returning();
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

/** What an address leading to another project takes with it: who read the one before, the projects it was linked to, and the day's readings. What is left out stays: it never opens anything. */
async function anotherProject(tx: Tx, row: AiRepository) {
  await tx.delete(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, row.id));
  await tx.delete(aiScopeRepositories).where(eq(aiScopeRepositories.repositoryId, row.id));
  await tx.delete(codeReads).where(eq(codeReads.repositoryId, row.id));
  return { sourceVersion: row.sourceVersion + 1, acceptedCommit: null, readersUrl: null, lastCommit: null, lastFetchAt: null, ...NO_COPY };
}

/**
 * Name, address, branch changed, if the settings are still the ones read: another address is another
 * project, a new host forgets the pinned host key (to be confirmed again) and asks for a token or a
 * password again, as another certificate authority does (whoever it vouches for would receive it). `key`: what reaches it from now on; `ca`: its host's certificate authority (absent:
 * the one there is). `seen`: the mark of what the window showed (assertSeen), when one asked. `written`: what else belongs to the same transaction, last.
 */
export async function updateRepo(read: AiRepository, o: { name: string; address: RepoAddress; branch: string | null; key?: RepoAccessSecret; ca?: string | null; seen?: string }, written?: (tx: Tx, row: AiRepository) => Promise<void>): Promise<AiRepository> {
  const https = o.key ? isHttps(o.key) : kindOf(read) !== "ssh";
  if (https !== httpsUrl(o.address.url)) throw new AccessRefused("access");
  if (https && !o.key && (o.address.host !== read.host || o.address.port !== read.port || (o.ca !== undefined && o.ca !== read.caCertificate))) throw new AccessRefused("secret");
  return getDb().transaction(async (tx) => {
    if (o.name !== read.name) {
      await namesHeld(tx);
      await assertFreeName(o.name, read.id, tx);
    }
    const row = await lockedAsRead(tx, read);
    if (o.seen !== undefined) await assertSeen(row, o.seen, tx);
    const moved = o.address.host !== row.host || o.address.port !== row.port;
    const [updated] = await tx
      .update(aiRepositories)
      .set({
        name: o.name,
        url: o.address.url,
        host: o.address.host,
        port: o.address.port,
        branch: o.branch,
        ...(o.key ? { ...accessColumns(row.id, o.address, o.key), status: "new", errorCode: null } : {}),
        caCertificate: https ? (o.ca === undefined ? row.caCertificate : o.ca) : null,
        ...(moved ? { hostKey: null, hostKeyFingerprint: null, hostKeyConfirmedAt: null, hostKeyConfirmedBy: null, status: "new", errorCode: null } : {}),
        ...(o.address.url !== row.url ? await anotherProject(tx, row) : o.branch !== row.branch ? { lastCommit: null, lastFetchAt: null, ...NO_COPY } : {}),
        updatedAt: new Date(),
      })
      .where(eq(aiRepositories.id, row.id))
      .returning();
    await written?.(tx, updated);
    return updated;
  });
}

/**
 * The branch has nothing in common with what was read before: still the same project, from `commit` on,
 * or another one at the same address, as if the address had changed. `seen`: what the question was asked about.
 */
export async function acceptHistory(id: number, o: { same: boolean; commit: string; seen: SourceSeen }): Promise<AiRepository> {
  return getDb().transaction(async (tx) => {
    const row = await lockedRepo(tx, id);
    if (!sameSource(row, o.seen) || row.copyError !== "otherHistory") throw new ChangedMeanwhile();
    const [updated] = await tx
      .update(aiRepositories)
      .set({ ...(o.same ? { acceptedCommit: o.commit, copyError: null } : await anotherProject(tx, row)), updatedAt: new Date() })
      .where(eq(aiRepositories.id, id))
      .returning();
    return updated;
  });
}

/** Another secret for the address there is: the old one stops working for us, so the repository waits to be tried again. */
export async function rotateRepoKey(read: AiRepository, key: RepoAccessSecret): Promise<AiRepository> {
  return (await replaceAccess(read, key, [read.id]))[0];
}

/**
 * The same, here or in every repository with the same deploy key: `ids` are exactly this one, or all of
 * them as they were shown (null: not said, refused when others share it). All in one transaction, their
 * rows held in one order; `written`: what else belongs to it, last. The first row returned is `read`'s.
 */
export async function replaceAccess(read: AiRepository, key: RepoAccessSecret, ids: readonly number[] | null, written?: (tx: Tx, rows: AiRepository[], before: AiRepository[]) => Promise<void>): Promise<AiRepository[]> {
  return getDb().transaction(async (tx) => {
    const mine = eq(aiRepositories.id, read.id);
    const held = await tx.select().from(aiRepositories).where(read.keyFingerprint ? or(mine, eq(aiRepositories.keyFingerprint, read.keyFingerprint)) : mine).orderBy(asc(aiRepositories.id)).for("update");
    const now = held.find((r) => r.id === read.id);
    if (!now) throw new RepoGone();
    if (settingsOf(now) !== settingsOf(read)) throw new ChangedMeanwhile();
    if (isHttps(key) !== httpsUrl(now.url)) throw new AccessRefused("access");
    const others = held.filter((r) => r.id !== read.id);
    if (ids === null && others.length) throw new KeyShared(others.map((r) => ({ id: r.id, name: r.name })));
    const everywhere = ids !== null && !sameIds(ids, [read.id]);
    if (everywhere && (isHttps(key) || !sameIds(ids, held.map((r) => r.id)))) throw new ChangedMeanwhile();
    const before = [now, ...(everywhere ? others : [])];
    const rows: AiRepository[] = [];
    for (const r of before) {
      const [row] = await tx
        .update(aiRepositories)
        .set({ ...accessColumns(r.id, r, key), status: "new", errorCode: null, updatedAt: new Date() })
        .where(eq(aiRepositories.id, r.id))
        .returning();
      rows.push(row);
    }
    await written?.(tx, rows, before);
    return rows;
  });
}

/** Gone, with its readers and links: only the one the window showed (`seen`, its mark), never what it was made into since. */
export async function deleteRepo(id: number, seen: string | undefined): Promise<void> {
  await getDb().transaction(async (tx) => {
    await assertSeen(await lockedRepo(tx, id), seen, tx);
    await tx.delete(aiRepositories).where(eq(aiRepositories.id, id));
  });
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
export async function noteRepoTest(read: AiRepository, answer: { ok: true; commit: string } | { ok: false; code: "hostKey" | "repoAuth" | "repoUnreachable" | "certificate" | "redirect" | "repoRef" }, now = new Date()): Promise<AiRepository> {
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
