// Issue planning paid with an API key (docs/work/ai-layer.md §4/§7, batch 6): the run goes to the AI
// runner as one job, Claude Code over the scope's repositories, checked out there without the paths
// never read. The server opens what the job needs (the key the requester's policy chose, each deploy
// key) and checks each repository's address again (it is pinned for the runner); the organisation's
// units are held against its caps before anything is spent and settled with what was used, or given
// back, however the run ends. What the runner says was read is checked again here, as a desktop's is.
import { and, asc, eq, gt } from "drizzle-orm";
import { aiAnalyses, aiOrgKeys, aiRepositories, aiScopeRepositories, type AiAnalysis, type AiProjectScope, type AiRepository } from "@db/schema";
import type { Locale } from "@contracts/i18n";
import { getDb } from "../../queries/connection";
import type { Account } from "../../queries/accounts";
import { env } from "../../lib/env";
import { parseStringList } from "../../lib/json";
import { noteAiRun } from "../../ops/metrics";
import { orgKeyFor, personalKeyOf } from "../keys";
import { policyOf } from "../policy";
import { aiBudgets, claudeConfig } from "../settings";
import { capsFor, recordUsage, reserve, settle } from "../usage";
import type { AiUsage } from "../types";
import { assertSafeSshHost, SshAddressError } from "../repos/sshAddress";
import { repoPrivateKey } from "../repos/store";
import { currentRunner, noteRunner, RunnerUnavailable } from "../runner/client";
import { RUNNER_PROTOCOL_DATA, type RunnerEvent, type RunnerJob, type RunnerRepo } from "../runner/protocol";
import { closeRunData, openRunData, runSources } from "../data/runAccess";
import { runDataPath } from "../data/routes";
import { trackRun } from "./inflight";
import { noteProgress } from "./progress";
import { forbiddenRead } from "./local";
import { planningMessages, type ChatTurnInput } from "./prompt";
import { featureOf, resultJsonSchemaFor, resultSchemaFor } from "./schema";
import { finish, tellViewers, type IssueRow } from "./store";

/** Units held against the organisation's caps while one run is under way (settled to what it used). */
export const RUN_UNITS_HELD = 600_000;
/** Turns, dollars and minutes one run may take on the runner (within the claim's 15 minutes). */
export const RUNNER_MAX_TURNS = 60;
export const RUNNER_MAX_USD = 5;
export const RUNNER_TIMEOUT_MS = 11 * 60_000;
/** How often a run on the runner checks its claim still holds (a cancel from another replica, lost on the way). */
export const CLAIM_CHECK_MS = 30_000;

type Clock = () => number;

export type ServerRunContext = {
  run: AiAnalysis;
  user: Account;
  copy: { markdown: string; fingerprint: string };
  row: IssueRow;
  scope: AiProjectScope | undefined;
  locale: Locale;
  /** A chat turn's thread, read when it runs */
  chat?: ChatTurnInput;
  now: Clock;
  /** The worker stopping (shutdown): the run waits again */
  signal?: AbortSignal;
  /** A passing failure: tried again later, or failed once out of tries */
  retryOrFail: (run: AiAnalysis, code: string, now: number) => Promise<void>;
};

/** The scope's repositories, by name. */
async function reposOf(scopeId: number): Promise<AiRepository[]> {
  const rows = await getDb()
    .select({ r: aiRepositories })
    .from(aiScopeRepositories)
    .innerJoin(aiRepositories, eq(aiRepositories.id, aiScopeRepositories.repositoryId))
    .where(eq(aiScopeRepositories.scopeId, scopeId))
    .orderBy(asc(aiRepositories.name), asc(aiRepositories.id));
  return rows.map((x) => x.r);
}

/** Folder names for the repositories inside a run (what the model sees them as): from their names, unique. */
export function labelsFor(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name, i) => {
    const base =
      name
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[-._]+|[-._]+$/g, "")
        .slice(0, 48) || `repo-${i + 1}`;
    let label = base;
    for (let n = 2; taken.has(label); n++) label = `${base}-${n}`;
    taken.add(label);
    return label;
  });
}

/**
 * A run's held units released, once whoever asks (the worker at the run's end, the boot after a
 * crash): settled with what the run used, or given back with the run itself when it used nothing.
 */
export async function releaseReservation(runId: number, usage: AiUsage | null, generation?: number): Promise<void> {
  // Of that claim only: a late release (a stop that outlived its claim) never settles the next claim's.
  const mine = and(eq(aiAnalyses.id, runId), generation === undefined ? undefined : eq(aiAnalyses.generation, generation));
  const held = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ units: aiAnalyses.reservedUnits, day: aiAnalyses.reservedDay, orgKeyId: aiAnalyses.orgKeyId, userId: aiAnalyses.requestedBy, trigger: aiAnalyses.trigger })
      .from(aiAnalyses)
      .where(and(mine, gt(aiAnalyses.reservedUnits, 0)))
      .for("update");
    if (!row) return null;
    await tx.update(aiAnalyses).set({ reservedUnits: 0 }).where(mine);
    return row;
  });
  // A requester erased since: their day's rows went with them.
  if (!held || held.userId === null || held.orgKeyId === null || !held.day) return;
  await settle({ row: { userId: held.userId, feature: featureOf(held), provider: "claude", paidBy: "org", orgKeyId: held.orgKeyId }, day: held.day, units: held.units }, usage);
}

/** A repository's state after a run read it, or failed to. */
async function noteRepo(repo: AiRepository, o: { commit?: string; failed?: "hostKey" | "repoAuth" | "repoRef" | "repoUnreachable"; now: number }) {
  await getDb()
    .update(aiRepositories)
    .set(
      o.commit
        ? { status: "ok", lastCommit: o.commit, lastFetchAt: new Date(o.now), errorCode: null }
        : { status: o.failed === "hostKey" ? "hostKeyChanged" : "failed", errorCode: o.failed ?? null, updatedAt: new Date(o.now) },
    )
    .where(eq(aiRepositories.id, repo.id));
}

const usageOf = (e: Extract<RunnerEvent, { type: "done" | "failed" }>): AiUsage | null => (e.type === "done" ? e.usage : e.usage);

/**
 * One claimed run paid with a key, on the runner, to its end. Every way out releases what the
 * run held of the organisation's caps; a run stopped from outside (cancelled, its key or a
 * repository changed) or by a shutdown leaves its state to whoever stopped it.
 */
export async function runOnRunner(c: ServerRunContext): Promise<void> {
  const { run, user, now } = c;
  const gen = { generation: run.generation };
  const end = async (code: string, usage: AiUsage | null = null) => {
    noteAiRun(run.payMode, code, usage);
    await finish(run, "failed", code, { ...gen, now: now() });
  };
  const runner = currentRunner();
  if (!runner) return end("noProvider");
  if (!c.scope) return end("scopeGone");
  const rows = await reposOf(c.scope.id);
  if (rows.length === 0) return end("noRepos");
  if (rows.some((r) => !r.hostKey || r.status === "hostKeyChanged")) return end("repoNotReady");

  // The key the requester's policy chose: their own, or the organisation's assigned to them.
  const org = run.payMode === "org" ? await orgKeyFor(user.id) : null;
  const apiKey = run.payMode === "personal" ? await personalKeyOf(user.id) : org?.key;
  if (!apiKey) return end("credential");

  // Each address checked again now, and pinned for the runner (it never resolves one itself).
  const labels = labelsFor(rows.map((r) => r.name));
  const repos: RunnerRepo[] = [];
  for (const [i, r] of rows.entries()) {
    let ip: string;
    try {
      [ip] = await assertSafeSshHost(r.host, { databaseUrl: env.databaseUrl });
    } catch (e) {
      // A name that didn't resolve now may resolve on the next try; a refused host never will.
      if (e instanceof SshAddressError && e.problem !== "unresolved") return end("repoNotReady");
      return c.retryOrFail(run, "unreachable", now());
    }
    const privateKey = await repoPrivateKey(r.id);
    if (!privateKey || !r.hostKey || !ip) return end("repoNotReady");
    repos.push({ label: labels[i], url: r.url, host: r.host, ip, port: r.port, hostKey: r.hostKey, privateKey, branch: r.branch });
  }

  // The scope's databases checked safe, read through the server; a runner too old for them is said so.
  const sources = await runSources(c.scope.id);
  if (sources.length) {
    const health = await runner.health();
    if (!health) {
      noteRunner(false);
      return c.retryOrFail(run, "unreachable", now());
    }
    if (health.protocol < RUNNER_PROTOCOL_DATA) return end("runnerOutdated");
  }

  const deny = parseStringList(run.denyGlobs);
  const linkedProjects = parseStringList(c.scope.linkedProjects);
  const databases = sources.map((s) => ({ name: s.name, rows: s.rowsEnabled, rowCap: s.rowCap }));
  const [system, request] = planningMessages({ issue: c.copy.markdown, deny, addendum: c.scope.addendum, linkedProjects, roots: rows.map((r, i) => ({ label: r.name, path: labels[i] })), databases, locale: c.locale, chat: c.chat });
  const model = (await claudeConfig()).model;
  const job: RunnerJob = {
    runId: run.id,
    apiKey,
    model,
    system: system.content,
    prompt: request.content,
    schema: resultJsonSchemaFor(run.trigger),
    deny,
    repos,
    maxTurns: RUNNER_MAX_TURNS,
    maxBudgetUsd: RUNNER_MAX_USD,
    timeoutMs: RUNNER_TIMEOUT_MS,
  };

  // The organisation's units held before anything is spent; refused, the run fails as over budget.
  if (org) {
    const [{ policy }, server, [key]] = await Promise.all([policyOf(user), aiBudgets(), getDb().select({ cap: aiOrgKeys.monthlyUnitCap }).from(aiOrgKeys).where(eq(aiOrgKeys.id, org.id)).limit(1)]);
    const held = await reserve({ userId: user.id, feature: featureOf(run), provider: "claude", paidBy: "org", orgKeyId: org.id }, RUN_UNITS_HELD, { ...capsFor(server, policy?.budgets ?? null), keyCap: key?.cap ?? null }, new Date(now()));
    if (!held) return end("budget");
    const [marked] = await getDb()
      .update(aiAnalyses)
      .set({ reservedUnits: RUN_UNITS_HELD, reservedDay: held.day, orgKeyId: org.id })
      .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
      .returning();
    if (!marked) return settle(held, null);
  }

  const stop = new AbortController();
  const untrack = trackRun(run.id, stop);
  // A cancel told from another replica may be lost on the way (ikl_ai_cancel): the row says it too.
  // Looked at now and then; no longer this claim's, the runner is told to stop.
  const watching = setInterval(() => {
    void getDb()
      .select({ id: aiAnalyses.id })
      .from(aiAnalyses)
      .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
      .limit(1)
      .then(([still]) => {
        if (!still) stop.abort("ended");
      })
      .catch(() => undefined);
  }, CLAIM_CHECK_MS);
  watching.unref?.();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(RUNNER_TIMEOUT_MS + 60_000), ...(c.signal ? [c.signal] : [])]);
  let used: AiUsage | null = null;
  // The runner took the job (it told how far it got): a run timed out or cancelled from here on
  // counts against the organisation's caps as all it held, as it may have spent that much.
  let started = false;
  // The run's databases open to it from here to its end, with a token of its own.
  const access = sources.length ? openRunData(run, sources) : null;
  const callback = (env.aiRunnerCallbackUrl ?? `http://127.0.0.1:${env.port}`).replace(/\/+$/, "") + runDataPath(run.id);
  const sent: RunnerJob = access ? { ...job, data: { url: callback, token: access.token, sources: access.sources } } : job;
  try {
    let outcome: Extract<RunnerEvent, { type: "done" | "failed" }>;
    try {
      // Its phase and turns as they come, for the issue's viewers (a step lost to a failing call is no loss).
      const onProgress = (e: { phase: "fetch" | "agent"; turns: number }) => {
        started = true;
        return noteProgress(run, { phase: e.phase, steps: e.turns, last: null }).catch(() => undefined);
      };
      outcome = await runner.run(sent, { signal, onProgress });
      noteRunner(true);
    } catch (e) {
      if (e instanceof RunnerUnavailable) {
        noteRunner(e.kind !== "unreachable");
        if (e.kind === "refused") return end("noProvider");
        console.warn(`[ai] run ${run.id}: the AI runner is ${e.kind}; tried again later`);
        noteAiRun(run.payMode, "retry", null);
        return c.retryOrFail(run, e.kind === "busy" ? "rateLimited" : "unreachable", now());
      }
      // Stopped from outside or by a shutdown: whoever stopped it says what it is now.
      if (stop.signal.aborted || c.signal?.aborted) return;
      if (signal.aborted) return end("timeout");
      throw e;
    }
    const spent = usageOf(outcome);
    used = spent;
    if (run.payMode === "personal") await recordUsage({ userId: user.id, feature: featureOf(run), provider: "claude", paidBy: "personal", orgKeyId: null }, used, new Date(now()));
    const repoOf = (label: string | null) => rows[labels.indexOf(label ?? "")];
    if (outcome.type === "failed") {
      const code = outcome.code;
      if (code === "hostKey" || code === "repoAuth" || code === "repoRef" || code === "repoUnreachable") {
        const repo = repoOf(outcome.repo);
        if (repo) await noteRepo(repo, { failed: code, now: now() });
        if (code === "repoUnreachable") return c.retryOrFail(run, "unreachable", now());
        return end(code === "hostKey" ? "repoNotReady" : code, used);
      }
      if (code === "unreachable" || code === "rateLimited" || code === "busy") {
        noteAiRun(run.payMode, "retry", used);
        return c.retryOrFail(run, code === "unreachable" ? "unreachable" : "rateLimited", now());
      }
      if (code === "credential") console.warn(`[ai] run ${run.id}: Anthropic refused the ${org ? `organisation key #${org.id}` : "requester's own key"}`);
      if (code === "cancelled") return; // the runner was told to stop: by us, and whoever stopped it said what the run is
      return end(code === "agent" ? "cliFailed" : code, used);
    }
    // What was read, as the runner saw it in Claude Code's stream, checked again against the run's rules.
    if (forbiddenRead(outcome.observed, labels, deny)) {
      console.warn(`[ai] run ${run.id}: the runner reported a read the run's rules forbid; failed`);
      return end("denyViolation", used);
    }
    const parsed = resultSchemaFor(run.trigger).safeParse(outcome.result);
    if (!parsed.success) return end("badOutput", used);
    const read = [...new Set(outcome.observed.filter((x) => x.ok && x.via === "read" && x.root !== "").map((x) => (labels.length > 1 ? `${x.root}/${x.path}` : x.path)))].slice(0, 500);
    for (const r of outcome.repos) {
      const repo = repoOf(r.label);
      if (repo) await noteRepo(repo, { commit: r.commit, now: now() });
    }
    let provenance: Record<string, unknown> = {};
    try {
      const p: unknown = JSON.parse(run.provenance ?? "{}");
      if (p && typeof p === "object") provenance = p as Record<string, unknown>;
    } catch {
      // A provenance that isn't JSON is replaced.
    }
    const [done] = await getDb()
      .update(aiAnalyses)
      .set({
        status: "done",
        result: JSON.stringify({ ...parsed.data, filesRead: read }),
        errorCode: null,
        model,
        inputUnits: spent?.inputUnits ?? 0,
        outputUnits: spent?.outputUnits ?? 0,
        sourceHash: c.copy.fingerprint,
        sourceUpdatedAt: c.row.remoteUpdatedAt === null ? null : new Date(c.row.remoteUpdatedAt),
        provenance: JSON.stringify({
          ...provenance,
          runner: { repos: outcome.repos.map((r) => ({ label: r.label, name: repoOf(r.label)?.name ?? r.label, branch: repoOf(r.label)?.branch ?? null, commit: r.commit })), turns: outcome.turns, calls: outcome.observed.length, refused: outcome.observed.filter((x) => !x.ok).length },
          ...(access ? { data: { sources: access.sources.map((s) => s.name), calls: closeRunData(run.id) } } : {}),
        }),
        finishedAt: new Date(now()),
        leaseUntil: null,
      })
      .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
      .returning();
    noteAiRun(run.payMode, "done", used);
    if (done) await tellViewers(done);
  } finally {
    clearInterval(watching);
    closeRunData(run.id);
    untrack();
    if (org) await releaseReservation(run.id, used ?? (started ? { inputUnits: RUN_UNITS_HELD, outputUnits: 0 } : null), run.generation);
  }
}
