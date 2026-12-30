// Keeping the copies people read at their branch's last commit (docs/work/reference-code.md). The
// worker (roles.ts), every two minutes and at once after a change in the settings, tells the runner
// which repositories are open to someone and hands it the key of each one it can reach; the runner
// looks at each branch and makes a new copy when it moved (runner/library.ts). What the runner says
// back is written on the repository, unless its settings changed meanwhile. Nothing is ever deleted
// because a host, its name or a key failed: only a repository no longer open to anyone goes.
import { createHash } from "node:crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { aiRepositories, codeRepositoryAccess, type AiRepository } from "@db/schema";
import type { CopyErrorCode } from "@contracts/code";
import { env } from "../lib/env";
import { inMaintenance, whenMaintenanceEnds } from "../lib/maintenance";
import { listen, notify, onReconnect } from "../lib/pgListen";
import { getDb } from "../queries/connection";
import { readingState } from "./access";
import { rulesOf } from "./deny";
import { lockedRepo, RepoGone } from "./repos/row";
import { assertSafeSshHost, SshAddressError } from "./repos/sshAddress";
import { openAccess } from "./repos/store";
import { currentRunner } from "./runner/client";
import type { CopyState, SyncAnswer, SyncRepo, SyncRequest } from "./runner/protocol";

export const SYNC_EVERY_MS = 2 * 60_000;
/** While the runner is at work, how often it is asked how it goes. */
const FOLLOW_MS = 4_000;

/**
 * The settings a look is made with, in short: what was said of others isn't about this repository any
 * more. Another secret is a reason to look again at once. When the host's key was confirmed too: the same key confirmed again is a reason to look again.
 */
export const printOf = (r: Pick<AiRepository, "url" | "sourceVersion" | "acceptedCommit" | "branch" | "hostKey" | "hostKeyConfirmedAt" | "keyFingerprint" | "accessKind" | "accessUser" | "secretVersion" | "caCertificate">, deny: readonly string[]): string =>
  createHash("sha256")
    .update(JSON.stringify([r.url, r.sourceVersion, r.acceptedCommit, r.branch, r.hostKey, r.hostKeyConfirmedAt?.getTime() ?? null, r.keyFingerprint, r.accessKind, r.accessUser, r.secretVersion, r.caCertificate, [...deny].sort()]))
    .digest("hex")
    .slice(0, 32);

/** The repositories open to someone, by id. */
export async function openRepos(): Promise<AiRepository[]> {
  const open = getDb().selectDistinct({ id: codeRepositoryAccess.repositoryId }).from(codeRepositoryAccess);
  return getDb().select().from(aiRepositories).where(inArray(aiRepositories.id, open)).orderBy(asc(aiRepositories.id));
}

/** A repository as the runner needs it for a look, or why it can't be reached now. */
async function handed(r: AiRepository, deny: string[]): Promise<{ ok: true; repo: SyncRepo } | { ok: false; error: CopyErrorCode }> {
  // Of the row this address was read from: a secret changed meanwhile is another look's.
  const opened = openAccess(r);
  if (!opened.ok) return opened;
  let ip: string | undefined;
  try {
    [ip] = await assertSafeSshHost(r.host, { databaseUrl: env.databaseUrl });
  } catch (e) {
    if (!(e instanceof SshAddressError)) throw e;
    return { ok: false, error: e.problem === "unresolved" ? "unresolved" : "host" };
  }
  if (!ip) return { ok: false, error: "unresolved" };
  return { ok: true, repo: { id: r.id, sourceVersion: r.sourceVersion, acceptedCommit: r.acceptedCommit, url: r.url, host: r.host, ip, port: r.port, ...opened.access, branch: r.branch, deny, print: printOf(r, deny) } };
}

/** Why some repositories couldn't be handed over in the last round, by id. */
type Blocked = ReadonlyMap<number, CopyErrorCode>;

/** What the runner says of a repository, kept: only while its settings are still the ones it was looked at with. Why it couldn't be handed over since is the newer reason. */
async function note(s: CopyState, blocked: Blocked): Promise<void> {
  const checkedAt = s.checkedAt;
  if (checkedAt === null) return;
  await getDb()
    .transaction(async (tx) => {
      const row = await lockedRepo(tx, s.id);
      const deny = rulesOf(row);
      if (deny === null || printOf(row, deny) !== s.print) return;
      const at = s.ready ? new Date(s.ready.committedAt) : null;
      const readyAt = at && !Number.isNaN(at.getTime()) ? at : null;
      const said = { readyCommit: s.ready?.commit ?? null, readyBranch: s.ready?.branch ?? null, copyError: blocked.get(s.id) ?? s.error };
      // While one is being copied the others are heard of every few seconds, with nothing new.
      const same = row.readyCommit === said.readyCommit && row.readyBranch === said.readyBranch && row.copyError === said.copyError && row.readyAt?.getTime() === readyAt?.getTime() && row.checkedAt?.getTime() === checkedAt;
      if (same && s.error !== "hostKey") return;
      await tx
        .update(aiRepositories)
        .set({
          ...said,
          readyAt,
          checkedAt: new Date(checkedAt),
          // Another host key than the pinned one: no connection until an administrator confirms it again.
          ...(s.error === "hostKey" ? { status: "hostKeyChanged", errorCode: "hostKey" } : {}),
        })
        .where(eq(aiRepositories.id, s.id));
    })
    .catch((e: unknown) => {
      if (!(e instanceof RepoGone)) throw e;
    });
}

/** How a round went: whether the runner took it, is still at work, and what couldn't be handed to it. */
type Round = { told: boolean; busy: boolean; blocked: Blocked };
const UNTOLD: Round = { told: false, busy: false, blocked: new Map() };

/**
 * One round: the runner told what there is, and what it knows written down. Nothing is told while the
 * server is in maintenance or the runner can't take it.
 */
export async function syncRound(now: readonly number[] = []): Promise<Round> {
  if (inMaintenance()) return UNTOLD;
  const runner = currentRunner();
  if (!runner || (await readingState()) !== "ok") return UNTOLD;
  // Open to someone at the address there is now: the copy of any other goes.
  const rows = (await openRepos()).filter((r) => r.readersUrl === r.url);
  const repos: SyncRepo[] = [];
  const keep: SyncRequest["keep"] = [];
  const blocked = new Map<number, CopyErrorCode>();
  const denied = rows.map((r) => ({ r, deny: rulesOf(r) }));
  // Together: a name server that doesn't answer is waited for once, not once for each repository.
  const ready = await Promise.all(denied.map(async ({ r, deny }) => (deny === null ? null : handed(r, deny))));
  for (const [i, { r, deny }] of denied.entries()) {
    keep.push({ id: r.id, url: r.url, sourceVersion: r.sourceVersion, ...(deny === null ? {} : { deny }) });
    // What is left out can't be told: nobody reads it, and no copy is made without knowing. The one there stays.
    const h = ready[i];
    if (h === null) continue;
    if (h.ok) repos.push(h.repo);
    else blocked.set(r.id, h.error);
  }
  const writeDown = async (id: number, error: CopyErrorCode) => {
    if (rows.find((r) => r.id === id)?.copyError !== error) await getDb().update(aiRepositories).set({ copyError: error }).where(eq(aiRepositories.id, id));
  };
  for (const [id, error] of blocked) await writeDown(id, error);
  const said = await runner.sync({ keep, repos, now: [...now] });
  // What the runner would not take of one repository: the others went on.
  for (const id of said.refused ?? []) {
    if (blocked.has(id)) continue;
    blocked.set(id, "failed");
    await writeDown(id, "failed");
  }
  return { told: true, busy: await noteAll(said, blocked), blocked };
}

async function noteAll(said: SyncAnswer, blocked: Blocked): Promise<boolean> {
  for (const s of said.repos) if (!s.busy) await note(s, blocked);
  return said.repos.some((s) => s.busy);
}

/** While the runner is at work: only how it goes, no name looked up and no key opened again. */
async function followRound(last: Round): Promise<Round> {
  const runner = currentRunner();
  if (inMaintenance() || !runner) return UNTOLD;
  return { ...last, busy: await noteAll(await runner.copies(), last.blocked) };
}

type Loop = { /** The round to follow, and until when */ follow: { round: Round; until: number } | null; timer: ReturnType<typeof setTimeout> | null; running: Promise<void> | null; again: boolean; now: Set<number>; stopped: boolean; unwatch: () => void };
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
  const follow = l.follow;
  l.follow = null;
  const asked = follow ? [] : [...l.now];
  if (!follow) l.now.clear();
  l.running = (follow ? followRound(follow.round) : syncRound(asked))
    .catch((e: unknown) => (failed(e), UNTOLD))
    .then((round) => {
      l.running = null;
      // Asked for by hand and not heard: asked again with the next round.
      if (!round.told) for (const id of asked) l.now.add(id);
      const again = l.again;
      l.again = false;
      const until = follow?.until ?? Date.now() + SYNC_EVERY_MS;
      if (!again && round.busy && Date.now() < until) l.follow = { round, until };
      later(l, again || (follow !== null && !l.follow && round.busy) ? 0 : l.follow ? FOLLOW_MS : SYNC_EVERY_MS);
    });
}

/** Something changed: a whole round, not a look at how the last one goes. */
function whole(l: Loop): void {
  l.follow = null;
  run(l);
}

/** Starts the rounds (the worker's jobs, roles.ts); the returned stop waits for the one under way. */
export function startCodeSync(): () => Promise<void> {
  const l: Loop = { follow: null, timer: null, running: null, again: false, now: new Set(), stopped: false, unwatch: whenMaintenanceEnds(() => whole(l)) };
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
    whole(loop);
  });
  onReconnect(() => void (loop && whole(loop)));
}
