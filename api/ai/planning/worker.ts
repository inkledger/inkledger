// The server's planning worker (docs/work/ai-layer.md §7): runs the queued runs this server pays
// for itself (the simulator now; the organisation's and personal keys from batches 5–6). Woken by
// events (a run queued, the boot, a retry's due time: one timer to the earliest, no polling);
// claims with FOR UPDATE SKIP LOCKED; a result is written only while its claim (generation) holds.
// Started by the boot only: tests drain it (drainPlanning) with their own clock.
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { aiAnalyses, aiProjectScopes, connections, type AiAnalysis } from "@db/schema";
import { isLocale } from "@contracts/i18n";
import { getDb } from "../../queries/connection";
import { holds, userById, withAccess, type Account } from "../../queries/accounts";
import { inMaintenance, whenMaintenanceEnds } from "../../lib/maintenance";
import { parseStringList } from "../../lib/json";
import { agentCopy } from "../../issues/agentCopy";
import { aiEnabled } from "../settings";
import { resolutionFor } from "../registry";
import { SIMULATED_PLAN, simulatorProvider } from "../providers/simulator";
import { AiError, type AiMessage, type AiProvider } from "../types";
import { planningMessages, type ChatTurnInput } from "./prompt";
import { featureOf, resultSchemaFor } from "./schema";
import { chatTurnInput } from "./chatTurn";
import { releaseReservation, runOnRunner } from "./serverRun";
import { finish, issueRowOf, SERVER_PAY_MODES, tellViewers } from "./store";
import { runningHere, setWorkerHere, stopRunning } from "./inflight";
import { env } from "../../lib/env";
import { listen, notify, onReconnect } from "../../lib/pgListen";

/** How long a claim holds before another may take the run. */
const LEASE_MS = 15 * 60_000;
/** Longest a model may take for one plan. */
const RUN_TIMEOUT_MS = 10 * 60_000;
/** Tries before a run that keeps failing for a passing reason (unreachable, slow) fails. */
export const MAX_ATTEMPTS = 3;
const backoffMs = (attempts: number) => 60_000 * 2 ** Math.max(0, attempts - 1);

type Clock = () => number;

const asDate = (epochMs: number | null) => (epochMs === null ? null : new Date(epochMs));

/** The next queued run this server runs, claimed: its status running, its generation bumped. */
export async function claimNext(now: number): Promise<AiAnalysis | null> {
  return getDb().transaction(async (tx) => {
    const [pick] = await tx
      .select({ id: aiAnalyses.id })
      .from(aiAnalyses)
      .where(and(eq(aiAnalyses.status, "queued"), inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES]), or(isNull(aiAnalyses.nextAttemptAt), lte(aiAnalyses.nextAttemptAt, new Date(now)))))
      .orderBy(asc(aiAnalyses.createdAt), asc(aiAnalyses.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!pick) return null;
    const [run] = await tx
      .update(aiAnalyses)
      .set({
        status: "running",
        attempts: sql`${aiAnalyses.attempts} + 1`,
        generation: sql`${aiAnalyses.generation} + 1`,
        startedAt: new Date(now),
        leaseUntil: new Date(now + LEASE_MS),
        nextAttemptAt: null,
        // A new claim starts from nothing: an earlier claim's steps are not this one's.
        progress: null,
        progressAt: null,
      })
      .where(eq(aiAnalyses.id, pick.id))
      .returning();
    return run;
  });
}

/** The provider a server pay mode runs on in this process: the simulator; a key's runs go to the runner (serverRun.ts). */
function providerFor(payMode: string): AiProvider | null {
  return payMode === "simulator" ? simulatorProvider : null;
}

/** Paid with an API key: run by Claude Code on the AI runner, never in this process. */
const onRunner = (payMode: string) => payMode === "org" || payMode === "personal";

/** A passing failure: tried again later (backoff), or failed once out of tries. */
async function retryOrFail(run: AiAnalysis, code: string, now: number): Promise<void> {
  if (run.attempts >= MAX_ATTEMPTS) {
    await finish(run, "failed", code, { generation: run.generation, now });
    return;
  }
  const [back] = await getDb()
    .update(aiAnalyses)
    .set({ status: "queued", errorCode: code, leaseUntil: null, nextAttemptAt: new Date(now + backoffMs(run.attempts)) })
    .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
    .returning();
  if (back) await tellViewers(back);
}

/** The simulator's chat reply (tests, demos). */
export const SIMULATED_REPLY = "The range can be computed from the closed issues the plan names; nothing in the chat changes the plan.";

/** One structured answer, with one repair when the first doesn't fit the schema (a chat turn's carries its reply). */
async function plan(provider: AiProvider, messages: AiMessage[], signal: AbortSignal, trigger: string) {
  const schema = resultSchemaFor(trigger);
  const o = { signal, timeoutMs: RUN_TIMEOUT_MS, numCtx: 32_768, numPredict: 4_096, simulated: trigger === "chat" ? { ...SIMULATED_PLAN, reply: SIMULATED_REPLY } : SIMULATED_PLAN };
  try {
    return await provider.chat(schema, messages, o);
  } catch (e) {
    if (!(e instanceof AiError) || e.kind !== "bad") throw e;
    const repair: AiMessage = { role: "user", content: `Your answer did not match the schema (${e.message.slice(0, 300)}). Answer again with JSON matching the schema only.` };
    return provider.chat(schema, [...messages, repair], o);
  }
}

/** The requester as they are now: gone or disabled is null. */
async function requesterOf(run: AiAnalysis): Promise<Account | null> {
  if (run.requestedBy === null) return null;
  const found = await userById(run.requestedBy);
  return found && !found.disabledAt ? withAccess(found) : null;
}

const localeOf = (run: AiAnalysis) => {
  try {
    const p: unknown = JSON.parse(run.provenance ?? "{}");
    const locale = p && typeof p === "object" && "locale" in p ? p.locale : undefined;
    return isLocale(locale) ? locale : "en";
  } catch {
    return "en";
  }
};

/**
 * A claimed run, to its end: the requester still allowed and paying the same way, the issue
 * still theirs, its words read (an automatic run of words already planned is dropped), then
 * the plan asked for, checked and stored while the claim holds.
 */
export async function runClaimed(run: AiAnalysis, o: { now: Clock; signal?: AbortSignal }): Promise<void> {
  const gen = { generation: run.generation };
  const user = await requesterOf(run);
  if (!user || !holds(user, "useAi")) return void (await finish(run, "failed", "requesterGone", { ...gen, now: o.now() }));
  const r = await resolutionFor(user, featureOf(run));
  if (!r.ok) return void (await finish(run, "failed", r.refusal, { ...gen, now: o.now() }));
  if (r.payMode !== run.payMode) {
    // The requester's policy changed: the run waits again, paid the new way (a desktop's, maybe).
    const [moved] = await getDb()
      .update(aiAnalyses)
      .set({ status: "queued", payMode: r.payMode, provider: r.provider, leaseUntil: null })
      .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
      .returning();
    if (moved) await tellViewers(moved);
    return;
  }
  const provider = providerFor(run.payMode);
  if (!provider && !onRunner(run.payMode)) return void (await finish(run, "failed", "noProvider", { ...gen, now: o.now() }));
  const [conn] = run.connectionId === null ? [] : await getDb().select().from(connections).where(and(eq(connections.id, run.connectionId), eq(connections.userId, user.id), isNull(connections.archivedAt))).limit(1);
  const row = conn ? await issueRowOf(user.id, conn.id, run.issueKey) : null;
  if (!conn || !row || row.remoteId !== run.issueRemoteId) return void (await finish(run, "failed", "noAccess", { ...gen, now: o.now() }));
  let copy;
  try {
    copy = await agentCopy(user, run.issueKey, { connectionId: conn.id, attachments: "names" });
  } catch (e) {
    if (e instanceof TRPCError && e.code === "NOT_FOUND") return void (await finish(run, "failed", "noAccess", { ...gen, now: o.now() }));
    return retryOrFail(run, "unreachable", o.now());
  }
  if (run.trigger === "assigned" && run.parentId !== null) {
    const [parent] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, run.parentId)).limit(1);
    if (parent?.status === "done" && parent.sourceHash === copy.fingerprint) {
      // Assigned again, words unchanged: the plan in place stays, this run never was.
      const [dropped] = await getDb().delete(aiAnalyses).where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running"))).returning();
      if (dropped) {
        const [kept] = await getDb().update(aiAnalyses).set({ sourceUpdatedAt: asDate(row.remoteUpdatedAt) }).where(eq(aiAnalyses.id, parent.id)).returning();
        await tellViewers(kept ?? parent);
      }
      return;
    }
  }
  const [scope] = run.scopeId === null ? [] : await getDb().select().from(aiProjectScopes).where(eq(aiProjectScopes.id, run.scopeId)).limit(1);
  // A chat turn reads its thread now; gone, or the AI out of it, the turn has nothing to answer.
  let chat: ChatTurnInput | undefined;
  if (run.trigger === "chat") {
    const input = await chatTurnInput(run);
    if (!input) return void (await finish(run, "cancelled", "chatGone", { ...gen, now: o.now() }));
    chat = input;
  }
  if (!provider) return runOnRunner({ run, user, copy, row, scope, locale: localeOf(run), chat, now: o.now, signal: o.signal, retryOrFail });
  const messages = planningMessages({
    issue: copy.markdown,
    deny: parseStringList(run.denyGlobs),
    addendum: scope?.addendum ?? "",
    linkedProjects: scope ? parseStringList(scope.linkedProjects) : [],
    roots: [],
    locale: localeOf(run),
    chat,
  });
  const timeout = AbortSignal.timeout(RUN_TIMEOUT_MS);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  let result;
  try {
    result = await plan(provider, messages, signal, run.trigger);
  } catch (e) {
    if (o.signal?.aborted) return; // shutting down: requeued by stopPlanningWorker
    if (!(e instanceof AiError)) throw e;
    if (e.kind === "slow" || e.kind === "unreachable" || e.kind === "rateLimited") return retryOrFail(run, e.kind, o.now());
    const code = e.kind === "bad" ? "badOutput" : e.kind === "auth" ? "credential" : e.kind === "budget" ? "budget" : "noProvider";
    return void (await finish(run, "failed", code, { ...gen, now: o.now() }));
  }
  const [done] = await getDb()
    .update(aiAnalyses)
    .set({
      status: "done",
      result: JSON.stringify(result),
      errorCode: null,
      model: provider.model,
      sourceHash: copy.fingerprint,
      sourceUpdatedAt: asDate(row.remoteUpdatedAt),
      finishedAt: new Date(o.now()),
      leaseUntil: null,
    })
    .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
    .returning();
  if (done) await tellViewers(done);
}

/**
 * Every claimable run, one after the other, until none is left (tests; the worker's loop). Returns how many ran.
 * `held` keeps the claims under way (id → generation): one cut by `signal` stays there, for its stop to requeue.
 */
export async function drainPlanning(o: { now?: Clock; signal?: AbortSignal; held?: Map<number, number> } = {}): Promise<number> {
  const now = o.now ?? Date.now;
  let ran = 0;
  for (;;) {
    if (o.signal?.aborted) return ran;
    const run = await claimNext(now());
    if (!run) return ran;
    ran++;
    o.held?.set(run.id, run.generation);
    await tellViewers(run);
    try {
      await runClaimed(run, { now, signal: o.signal });
    } catch (e) {
      console.warn(`[ai] run ${run.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      await retryOrFail(run, "unreachable", now());
    }
    if (!o.signal?.aborted) o.held?.delete(run.id);
  }
}

/**
 * Runs left running by a crash (their claim ran out: no one renews a server run's lease, so one
 * still within it is alive on some worker, maybe another one during a deploy) and the claims
 * `held` here that a stop cut: waiting again, or failed once out of tries.
 */
export async function requeueInterrupted(now = Date.now(), o: { held?: ReadonlyMap<number, number>; all?: boolean } = {}): Promise<number> {
  const db = getDb();
  const running = await db.select().from(aiAnalyses).where(and(eq(aiAnalyses.status, "running"), inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES])));
  const stuck = running.filter((run) => o.all || run.leaseUntil === null || run.leaseUntil.getTime() < now || o.held?.get(run.id) === run.generation);
  for (const run of stuck) {
    // Units a crashed run still held against the organisation's caps are given back first.
    await releaseReservation(run.id, null, run.generation);
    if (run.attempts >= MAX_ATTEMPTS) await finish(run, "failed", "interrupted", { now, generation: run.generation });
    else {
      const [back] = await db
        .update(aiAnalyses)
        .set({ status: "queued", errorCode: "interrupted", leaseUntil: null })
        .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
        .returning();
      if (back) await tellViewers(back);
    }
  }
  return stuck.length;
}

type Worker = { stop: AbortController; busy: Promise<void> | null; again: boolean; timer: ReturnType<typeof setTimeout> | null; now: Clock; held: Map<number, number>; unwatch: () => void };
let worker: Worker | null = null;

/**
 * When the earliest retry is due, or the earliest claim of a run under way runs out (its worker may
 * have died: it is taken back then), wake then (one timer, not polling).
 */
async function wakeForRetries(w: Worker): Promise<void> {
  const server = inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES]);
  const [[retry], [lease]] = await Promise.all([
    getDb()
      .select({ at: aiAnalyses.nextAttemptAt })
      .from(aiAnalyses)
      .where(and(eq(aiAnalyses.status, "queued"), server, sql`${aiAnalyses.nextAttemptAt} IS NOT NULL`))
      .orderBy(asc(aiAnalyses.nextAttemptAt))
      .limit(1),
    getDb()
      .select({ at: aiAnalyses.leaseUntil })
      .from(aiAnalyses)
      .where(and(eq(aiAnalyses.status, "running"), server, sql`${aiAnalyses.leaseUntil} IS NOT NULL`))
      .orderBy(asc(aiAnalyses.leaseUntil))
      .limit(1),
  ]);
  if (w.timer) clearTimeout(w.timer);
  w.timer = null;
  const due = [retry?.at, lease?.at].filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
  if (due.length === 0 || w.stop.signal.aborted) return;
  w.timer = setTimeout(kickHere, Math.max(0, Math.min(...due) - w.now()) + 50);
  w.timer.unref?.();
}

async function loop(w: Worker): Promise<void> {
  // A kick while the retry timer is armed (again set after the drain) looks once more: never lost.
  for (;;) {
    do {
      w.again = false;
      // Paused while the server is in maintenance (its end kicks again) or AI is switched off: the runs wait.
      if (inMaintenance() || !(await aiEnabled())) return;
      // Claims run out under a worker that died: waiting again before anything is claimed.
      await requeueInterrupted(w.now());
      await drainPlanning({ now: w.now, signal: w.stop.signal, held: w.held });
    } while (w.again && !w.stop.signal.aborted);
    await wakeForRetries(w);
    if (!w.again || w.stop.signal.aborted) return;
  }
}

const KICK = "ikl_ai_kick";

/**
 * A run may be waiting: the worker looks. Here when this process runs the worker; told to the
 * worker (ikl_ai_kick) otherwise: from a web replica, or a worker waiting for the lease (alone,
 * role "all" or the tests, that is this process again, where nothing runs it).
 */
export function kickPlanning(): void {
  if (!worker) return notify(KICK, "");
  kickHere();
}

/** The worker of this process looks (nothing when it isn't started). */
function kickHere(): void {
  const w = worker;
  if (!w || w.stop.signal.aborted) return;
  if (w.busy) {
    w.again = true;
    return;
  }
  w.busy = loop(w)
    .catch((e: unknown) => console.warn(`[ai] planning worker: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      w.busy = null;
    });
}

/** Starts the worker (the boot): runs left running are taken back, then whatever waits runs. */
export async function startPlanningWorker(o: { now?: Clock } = {}): Promise<void> {
  if (worker) return;
  worker = { stop: new AbortController(), busy: null, again: false, timer: null, now: o.now ?? Date.now, held: new Map(), unwatch: whenMaintenanceEnds(kickHere) };
  setWorkerHere(true);
  // Alone (role "all"), every run left running was this process's before it restarted: all taken
  // back at once, as always. In a cluster only those whose claim ran out (another worker may hold the rest).
  await requeueInterrupted(worker.now(), { all: env.role === "all" });
  kickHere();
}

/** Stops the worker (shutdown): the run under way is aborted and waits again; at most `waitMs`. */
export async function stopPlanningWorker(waitMs = 5_000): Promise<void> {
  const w = worker;
  if (!w) return;
  worker = null;
  setWorkerHere(false);
  w.unwatch();
  w.stop.abort();
  if (w.timer) clearTimeout(w.timer);
  if (w.busy) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([w.busy, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }
  // What this worker had under way waits again now, its claim not yet run out: the next worker takes it at once.
  await requeueInterrupted(w.now(), { held: w.held }).catch(() => undefined);
}

/**
 * The connection telling this process of kicks and cancels came back: some may have been lost. The
 * worker looks again, and a run under way here that ended meanwhile (cancelled elsewhere) stops.
 */
export async function reconcileAfterReconnect(): Promise<void> {
  kickHere();
  const ids = runningHere();
  if (ids.length === 0) return;
  const still = await getDb().select({ id: aiAnalyses.id }).from(aiAnalyses).where(and(inArray(aiAnalyses.id, ids), eq(aiAnalyses.status, "running")));
  const alive = new Set(still.map((r) => r.id));
  stopRunning(ids.filter((id) => !alive.has(id)));
}

const g = globalThis as { __iklKickListening?: boolean };
if (!g.__iklKickListening) {
  g.__iklKickListening = true;
  listen(KICK, () => kickHere());
  onReconnect(() => void reconcileAfterReconnect().catch((e: unknown) => console.warn(`[ai] after reconnect: ${String(e)}`)));
}
