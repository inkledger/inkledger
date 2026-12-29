// Keeping the copies people read at their branch's last commit (docs/work/reference-code.md). The
// worker (roles.ts), every two minutes and at once after a change in the settings, tells the runner
// which repositories are open to someone and hands it the key of each one it can reach; the runner
// looks at each branch and makes a new copy when it moved (runner/library.ts). What the runner says
// back is written on the repository, unless its settings changed meanwhile. Nothing is ever deleted
// because a host, its name or a key failed: only a repository no longer open to anyone goes.
import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { aiRepositories, codeRepositoryAccess, type AiRepository } from "@db/schema";
import { env } from "../lib/env";
import { inMaintenance, whenMaintenanceEnds } from "../lib/maintenance";
import { listen, notify, onReconnect } from "../lib/pgListen";
import { getDb } from "../queries/connection";
import { denyOf } from "./deny";
import { assertSafeSshHost, SshAddressError } from "./repos/sshAddress";
import { repoPrivateKey } from "./repos/store";
import { copiesState, currentRunner } from "./runner/client";
import type { CopyState, SyncAnswer, SyncError, SyncRepo } from "./runner/protocol";

/** Why a repository can't be handed to the runner at all: said beside the runner's own reasons. */
export type CopyError = SyncError | "hostKeyMissing" | "keyUnreadable" | "host" | "unresolved";

export const SYNC_EVERY_MS = 2 * 60_000;
/** While the runner is at work, how often it is asked how it goes. */
const FOLLOW_MS = 4_000;

/** The settings a copy is made with, in short: a copy made with others is not this repository's any more. */
export const printOf = (r: Pick<AiRepository, "url" | "branch" | "hostKey" | "keyFingerprint">, deny: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify([r.url, r.branch, r.hostKey, r.keyFingerprint, [...deny].sort()])).digest("hex").slice(0, 32);

/** The repositories open to someone, by id. */
export async function openRepos(): Promise<AiRepository[]> {
  const open = getDb().selectDistinct({ id: codeRepositoryAccess.repositoryId }).from(codeRepositoryAccess);
  return getDb().select().from(aiRepositories).where(inArray(aiRepositories.id, open)).orderBy(asc(aiRepositories.id));
}

/** A repository as the runner needs it for a look, or why it can't be reached now. */
async function handed(r: AiRepository, deny: string[]): Promise<{ ok: true; repo: SyncRepo } | { ok: false; error: CopyError }> {
  if (!r.hostKey) return { ok: false, error: "hostKeyMissing" };
  if (r.status === "hostKeyChanged") return { ok: false, error: "hostKey" };
  let ip: string | undefined;
  try {
    [ip] = await assertSafeSshHost(r.host, { databaseUrl: env.databaseUrl });
  } catch (e) {
    if (!(e instanceof SshAddressError)) throw e;
    return { ok: false, error: e.problem === "unresolved" ? "unresolved" : "host" };
  }
  const privateKey = await repoPrivateKey(r.id);
  if (!privateKey) return { ok: false, error: "keyUnreadable" };
  if (!ip) return { ok: false, error: "unresolved" };
  return { ok: true, repo: { id: r.id, url: r.url, host: r.host, ip, port: r.port, hostKey: r.hostKey, privateKey, branch: r.branch, deny, print: printOf(r, deny) } };
}

/** What the runner says of a repository, kept: only while its settings are still the ones it was looked at with. */
async function note(s: CopyState): Promise<void> {
  if (s.checkedAt === null) return;
  const db = getDb();
  const [row] = await db.select().from(aiRepositories).where(eq(aiRepositories.id, s.id)).limit(1);
  if (!row) return;
  const deny = (await denyOf([row.id])).get(row.id) ?? [];
  if (printOf(row, deny) !== s.print) return;
  const readyAt = s.ready ? new Date(s.ready.committedAt) : null;
  await db
    .update(aiRepositories)
    .set({
      readyCommit: s.ready?.commit ?? null,
      readyBranch: s.ready?.branch ?? null,
      readyAt: readyAt && !Number.isNaN(readyAt.getTime()) ? readyAt : null,
      checkedAt: new Date(s.checkedAt),
      copyError: s.error,
      // Another host key than the pinned one: no connection until an administrator confirms it again.
      ...(s.error === "hostKey" ? { status: "hostKeyChanged", errorCode: "hostKey" } : {}),
    })
    .where(and(eq(aiRepositories.id, s.id), eq(aiRepositories.updatedAt, row.updatedAt)));
}

/**
 * One round: the runner told what there is, and what it knows written down. Whether it is still at
 * work on some. Nothing is told while the server is in maintenance or the runner can't take it.
 */
export async function syncRound(now: readonly number[] = []): Promise<{ busy: boolean }> {
  if (inMaintenance()) return { busy: false };
  const runner = currentRunner();
  if (!runner || (await copiesState()) !== "ok") return { busy: false };
  const rows = await openRepos();
  const deny = await denyOf(rows.map((r) => r.id));
  const repos: SyncRepo[] = [];
  for (const r of rows) {
    const h = await handed(r, deny.get(r.id) ?? []);
    if (h.ok) repos.push(h.repo);
    else if (r.copyError !== h.error) await getDb().update(aiRepositories).set({ copyError: h.error }).where(eq(aiRepositories.id, r.id));
  }
  const said = await runner.sync({ keep: rows.map((r) => ({ id: r.id, url: r.url })), repos, now: [...now] });
  return { busy: await noteAll(said) };
}

async function noteAll(said: SyncAnswer): Promise<boolean> {
  for (const s of said.repos) if (!s.busy) await note(s);
  return said.repos.some((s) => s.busy);
}

type Loop = { timer: ReturnType<typeof setTimeout> | null; running: Promise<void> | null; again: boolean; now: Set<number>; stopped: boolean; unwatch: () => void };
let loop: Loop | null = null;

const failed = (e: unknown) => console.warn(`[code] repositories not brought up to date: ${e instanceof Error ? e.message : String(e)}`);

function later(l: Loop, ms: number): void {
  if (l.stopped) return;
  if (l.timer) clearTimeout(l.timer);
  l.timer = setTimeout(() => run(l), ms);
  l.timer.unref?.();
}

/** A round, now; one under way does another after it. */
function run(l: Loop): void {
  if (l.stopped) return;
  if (l.running) {
    l.again = true;
    return;
  }
  const asked = [...l.now];
  l.now.clear();
  l.running = syncRound(asked)
    .then(
      ({ busy }) => busy,
      (e: unknown) => (failed(e), false),
    )
    .then((busy) => {
      l.running = null;
      const again = l.again;
      l.again = false;
      later(l, again ? 0 : busy ? FOLLOW_MS : SYNC_EVERY_MS);
    });
}

/** Starts the rounds (the worker's jobs, roles.ts); the returned stop waits for the one under way. */
export function startCodeSync(): () => Promise<void> {
  const l: Loop = { timer: null, running: null, again: false, now: new Set(), stopped: false, unwatch: whenMaintenanceEnds(() => run(l)) };
  loop = l;
  run(l);
  return async () => {
    l.stopped = true;
    l.unwatch();
    if (l.timer) clearTimeout(l.timer);
    if (loop === l) loop = null;
    await l.running;
  };
}

const CHANNEL = "ikl_code_sync";

/** The repositories or who reads them changed (or one is asked for by hand): the worker's next round is now. */
export function kickCodeSync(repositoryId?: number): void {
  notify(CHANNEL, repositoryId === undefined ? "" : String(repositoryId));
}

const g = globalThis as { __iklCodeSyncListening?: boolean };
if (!g.__iklCodeSyncListening) {
  g.__iklCodeSyncListening = true;
  listen(CHANNEL, (payload) => {
    if (!loop) return;
    const id = Number(payload);
    if (payload && Number.isInteger(id)) loop.now.add(id);
    run(loop);
  });
  onReconnect(() => void (loop && run(loop)));
}
