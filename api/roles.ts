// What runs beside the requests (docs/self-hosting.md "Behind nginx"): the sync, the mail check,
// the agents' timers, issue planning, the purges, licence renewals, backups and drills. One
// process runs them: role "all" (alone, at once, as always) or "worker". A worker holds a lease
// row while it runs them, so a second worker started during a deploy waits until the first gives
// it up (its shutdown) or stops renewing it (a crash), and never runs them alongside. One lease
// for every job: they move together, and there is one worker to run them.
import { env, roleRunsBackground, type ServerRole } from "./lib/env";
import { BACKGROUND_LEASE, LEASE_MS, releaseLease, takeLease } from "./lib/jobLeases";
import { purgeExpiredSessions } from "./queries/connection";
import { purgeDismissedNotifications } from "./routers/notifications";
import { purgeIdleModuleFiles } from "./modules/files";
import { purgeTrash } from "./queries/trash";
import { ACTIVATION_DEFAULTS, renewActivations } from "./modules/activation";
import { getServerSetting, setServerSetting } from "./lib/serverSettings";
import { ACTIVATION_KEYS } from "./modules/keys";
import { validLicenses } from "./modules/registry";
import { purgeWebhookDeliveries } from "./hooks";
import { purgeMailCopyReads, purgeOrphanMailCopies } from "./mail/copies";
import { startGoneCheck } from "./mail/goneCheck";
import { runFeedbackSync } from "./feedback/upstream";
import { purgeAudit } from "./lib/audit";
import { purgeTimerOps } from "./routers/timers";
import { purgeDecisions } from "./decisions/store";
import { purgeIdeas } from "./routers/ideas";
import { purgeWorkspace } from "./workspace/purge";
import { startSyncScheduler } from "./syncScheduler";
import { sweepAgentTimers } from "./agent/timers";
import { startPlanningWorker, stopPlanningWorker } from "./ai/planning/worker";
import { purgeAi } from "./ai/planning/store";
import { startCodeSync } from "./code/sync";
import { purgeCodeReads } from "./code/read";
import { startBackupScheduler } from "./backup";
import { startDrillScheduler } from "./backupDrill";
import { purgeExpiredAccess } from "./queries/accounts";
import { purgeSsoStates } from "./sso/store";
import { purgeChat } from "./chat/purge";
import { purgeDeviceLogins } from "./lib/deviceLogins";
import { purgeRateLimits } from "./lib/sharedLimiter";
import { PROCESS_NAME } from "./cluster/registry";

/** Stops what was started; resolves once the running passes ended (each bounded by its own stop). */
export type Stop = () => Promise<void>;

/** A held lease is renewed this often; a worker that stops renewing loses it after LEASE_MS (jobLeases.ts). */
export const BEAT_MS = 30_000;

/** This process, as the lease names it: the host and pid say who in a log, the id tells restarts apart. */
export const HOLDER = PROCESS_NAME;

/** Every job, started (the boot's former block, each under its own gate): their one stop. */
export function startJobs(): Stop {
  const stops: Stop[] = [];
  // Background tracker sync.
  stops.push(startSyncScheduler(env.syncIntervalMin));
  // Pinned mails deleted in Outlook, looked for daily (docs/work/ideas/mail-copies.md R-1.11); not on test servers' short lives.
  if (env.syncIntervalMin > 0) stops.push(startGoneCheck());
  // Coding agents' timers (docs/work/agent-tracking.md): stopped once the work is done even with no
  // session left to notice (an issue closed by hand on its tracker, arriving with the sync).
  if (env.syncIntervalMin > 0) {
    const sweeping = setInterval(() => void sweepAgentTimers().catch((e: unknown) => console.warn(`[agent-timers] ${String(e)}`)), 5 * 60_000);
    sweeping.unref();
    stops.push(() => Promise.resolve(clearInterval(sweeping)));
  }
  // Issue planning paid by this server (docs/work/ai-layer.md §7): runs whose claim ran out are taken back, then what waits runs.
  void startPlanningWorker().catch((e: unknown) => console.warn(`[ai] planning worker not started: ${String(e)}`));
  stops.push(() => stopPlanningWorker());
  // The copies of the repositories people's agents read (docs/work/reference-code.md), kept at their branch's last commit.
  stops.push(startCodeSync());
  if (env.isProduction) stops.push(startHousekeeping());
  return async () => {
    await Promise.all(stops.map((s) => s().catch((e: unknown) => console.warn(`[background] stop: ${String(e)}`))));
  };
}

const RENEWED_KEY = "store.renewedAt";

/**
 * At start, the licence renewal when its cadence is due: a restart inside the cadence doesn't ask the
 * store again (the interval keeps its own beat). A failed read is said, never left unhandled.
 */
export function renewWhenDue(renew: () => void): Promise<void> {
  return getServerSetting<number>(RENEWED_KEY, 0)
    .then((at) => {
      if (Date.now() - at >= ACTIVATION_DEFAULTS.renewEveryMs) renew();
    })
    .catch((e: unknown) => console.warn(`[modules] renewal check: ${String(e)}`));
}

/** Production only: the purges, licence renewals, backups and drills. */
function startHousekeeping(): Stop {
  const purge = () =>
    void Promise.all([purgeExpiredSessions(), purgeExpiredAccess(), purgeDismissedNotifications(), purgeIdleModuleFiles(), purgeTrash(), purgeWebhookDeliveries(), purgeTimerOps(), purgeDecisions(), purgeIdeas(), purgeMailCopyReads(), purgeOrphanMailCopies(), purgeWorkspace(), purgeAudit(), purgeSsoStates(), purgeChat(), purgeAi(), purgeCodeReads(), purgeDeviceLogins(), runFeedbackSync()]).catch((e: unknown) =>
      console.warn(`[purge] ${String(e)}`),
    );
  const purging = setInterval(purge, 6 * 3600 * 1000);
  purging.unref();
  // The shared rate limits keep a row per key and window: emptied often, so the table stays small.
  const limitsPurge = setInterval(() => void purgeRateLimits().catch((e: unknown) => console.warn(`[purge] rate limits: ${String(e)}`)), 5 * 60_000);
  limitsPurge.unref();
  const renew = () =>
    void validLicenses()
      .then((l) => renewActivations(l))
      .then(async (l) => (await setServerSetting(RENEWED_KEY, Date.now()), l))
      .then((done) => done.forEach((d) => !d.result.ok && console.warn(`[modules] licence ${d.id.slice(0, 6)}…: ${d.result.reason}`)))
      .catch((e: unknown) => console.warn(`[modules] renewal: ${String(e)}`));
  const renewing = setInterval(renew, ACTIVATION_DEFAULTS.renewEveryMs);
  renewing.unref();
  const stopBackups = startBackupScheduler();
  const stopDrills = startDrillScheduler();
  purge();
  // Module licences active on this server: renewed before they end (WP-19).
  if (ACTIVATION_KEYS.length === 0) console.warn("[modules] no activation key in this build: licences are not tied to a server");
  void renewWhenDue(renew);
  return () => {
    // Nor a purge, a licence renewal or a scheduled backup against a database about to close.
    clearInterval(purging);
    clearInterval(limitsPurge);
    clearInterval(renewing);
    stopBackups();
    stopDrills();
    return Promise.resolve();
  };
}

export type BackgroundOptions = {
  role?: ServerRole;
  /** What runs once this process may (the jobs; tests pass their own) */
  jobs?: () => Stop;
  holder?: string;
  /** A monotonic clock (ms): how long since this process last renewed its lease (tests pass their own) */
  now?: () => number;
  /** After each look at the lease, whether this process runs the jobs now (tests wait on it) */
  onLook?: (running: boolean) => void;
  /** How the lease is taken or renewed (tests pass their own) */
  take?: (name: string, holder: string) => Promise<boolean>;
};

/** A lease call that hasn't answered within a beat counts as failed: the jobs never outlive an unrenewed lease. */
function withinBeat<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer within a beat")), BEAT_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

/**
 * Starts the background jobs as the role says: "all" at once (no lease: alone by definition),
 * "worker" once it holds the lease (looked at every BEAT_MS, renewed while held; lost, the jobs
 * stop), "web" and "canary" never. The returned stop ends the jobs and gives the lease up.
 */
export function startBackground(o: BackgroundOptions = {}): Stop {
  const role = o.role ?? env.role;
  const jobs = o.jobs ?? startJobs;
  if (!roleRunsBackground(role)) return () => Promise.resolve();
  if (role === "all") return jobs();
  const holder = o.holder ?? HOLDER;
  const now = o.now ?? (() => performance.now());
  const take = o.take ?? takeLease;
  let running: Stop | null = null;
  /** When this process last renewed its lease, on its own clock */
  let renewedAt = 0;
  let stopped = false;
  let looking: Promise<void> = Promise.resolve();
  let waitingSaid = false;
  const look = async () => {
    let held: boolean;
    // Taken before the call: the database counts the lease from its own statement time, never earlier.
    const asked = now();
    try {
      held = await withinBeat(take(BACKGROUND_LEASE, holder));
    } catch (e) {
      // The database unreachable: what runs goes on (its own calls fail and retry); looked at again next beat.
      console.warn(`[background] lease: ${e instanceof Error ? e.message : String(e)}`);
      // Unrenewed for nearly a whole lease: another worker may take it soon, so the jobs stop here
      // first (one beat early), and never run on two workers at once.
      if (running && !stopped && now() - renewedAt >= LEASE_MS - BEAT_MS) {
        console.warn("[background] lease not renewed in time: stopping the background jobs here");
        const stop = running;
        running = null;
        await stop();
      }
      o.onLook?.(running !== null);
      return;
    }
    if (held) renewedAt = asked;
    if (stopped) return;
    try {
      await settle(held);
    } finally {
      o.onLook?.(running !== null);
    }
  };
  const settle = async (held: boolean) => {
    if (held && !running) {
      console.log(`[background] this worker runs the background jobs (${holder})`);
      running = jobs();
    } else if (!held && running) {
      console.warn("[background] another worker took the background jobs: stopping them here");
      const stop = running;
      running = null;
      await stop();
    } else if (!held && !waitingSaid) {
      console.log("[background] another worker runs the background jobs: waiting");
    }
    waitingSaid = !held;
  };
  const next = () => (looking = looking.then(look));
  void next();
  const beat = setInterval(() => void next(), BEAT_MS);
  beat.unref?.();
  return async () => {
    stopped = true;
    clearInterval(beat);
    await looking;
    const stop = running;
    running = null;
    await stop?.();
    await releaseLease(BACKGROUND_LEASE, holder).catch(() => undefined);
  };
}
