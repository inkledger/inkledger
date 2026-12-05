// Issue planning on this computer (docs/work/ai-layer.md §5, batch 4). In the desktop app the page
// claims the signed-in person's waiting runs, the app runs their Claude Code (src-tauri ai_local.rs)
// and the page posts what comes back. The app's window keeps its page when it is closed (it hides),
// so this also works with the window out of sight. Only on events, never on a timer: the page
// opening, a run queued for a desktop, the live connection back, the network back, a run ending.
import { useEffect } from "react";
import { TRPCClientError } from "@trpc/client";
import type { LiveEventType } from "@contracts/liveEvents";
import type { LocalJob, LocalOutcome } from "@contracts/aiLocal";
import { PROGRESS_VIAS, type AiRunProgress, type ProgressVia } from "@contracts/aiPlanning";
import { useAiAllowed } from "@/hooks/useAi";
import { aiLocalCancel, aiLocalDetect, aiLocalRun, aiLocalTake, isNative, nativeInfo, onNativeEvent, type AiLocalCall, type AiLocalEvent } from "@/lib/native";
import { trpc } from "@/lib/trpc";

/** A run's claim is renewed at most this often while the app reports tool calls. */
export const RENEW_EVERY_MS = 5 * 60_000;
/** How far the run has got goes to the server (with a renewal) at most this often: the issue's viewers see it move. */
export const PROGRESS_EVERY_MS = 3_000;

/**
 * What a call the app saw shows the issue's viewers: a file read, found by a search or listed, relative
 * to its folder (named first when the run reads several); null for a refused call or the run's own folder.
 */
export function shownCall(call: AiLocalCall | null | undefined, severalFolders: boolean): AiRunProgress["last"] {
  if (!call || !call.ok || call.root === "" || !(PROGRESS_VIAS as readonly string[]).includes(call.via)) return null;
  return { via: call.via as ProgressVia, path: severalFolders ? `${call.root}/${call.path}` : call.path };
}

/** Whether a call the app saw goes to the server now: its progress not told for a moment, or its claim due for renewal. */
export const progressDue = (now: number, toldAt: number, renewedAt: number): boolean => now - toldAt >= PROGRESS_EVERY_MS || now - renewedAt >= RENEW_EVERY_MS;

type Handler = (type: LiveEventType, data: unknown) => void;
let handler: Handler | null = null;

/** useLiveSync hands each live event here (one stream for the page). */
export function planningLiveEvent(type: LiveEventType, data: unknown): void {
  handler?.(type, data);
}

const field = (data: unknown, key: string): unknown => (typeof data === "object" && data !== null && key in data ? (data as Record<string, unknown>)[key] : undefined);

/** The server will never take this outcome (the run is gone, not the caller's, out of shape): dropped. */
export function refusedForGood(e: unknown): boolean {
  if (!(e instanceof TRPCClientError)) return false;
  const code: unknown = field(e.data, "code");
  return code === "NOT_FOUND" || code === "BAD_REQUEST" || code === "FORBIDDEN";
}

/** Which live events make the page look for a run to claim, or stop the one it runs. */
export function claimReason(type: LiveEventType, data: unknown, running: number | null): "claim" | "stop" | null {
  if (type === "hello") return "claim";
  if (type !== "analysis") return null;
  const status = field(data, "status");
  if (status === "queued" && field(data, "payMode") === "localClaude") return "claim";
  // Ended elsewhere (stopped, superseded, the requester gone) while this computer runs it.
  if (running !== null && field(data, "id") === running && (status === "cancelled" || status === "failed" || status === "superseded")) return "stop";
  return null;
}

/** A claimed job the app refused to start (out of shape for this build, busy, a folder it can't use): ended now, not left held until its claim runs out. */
export function refusedJob(job: Pick<LocalJob, "runId" | "generation">, now: number): LocalOutcome {
  return { runId: job.runId, generation: job.generation, outcome: "failed", errorCode: "cliFailed", result: null, observed: [], skipped: [], repos: [], usage: null, cliVersion: null, finishedAt: now };
}

/** In the desktop app, for someone who may plan issues: claims, runs and posts their desktop's runs. */
export function useLocalClaims(): void {
  const allowed = useAiAllowed("planning");
  const utils = trpc.useUtils();
  useEffect(() => {
    if (!allowed || !isNative()) return;
    const here = window.location.origin;
    let stopped = false;
    let busy = false;
    let again = false;
    let reported = false;
    /** The app on a computer (Android and iOS have no Claude Code): asked once. */
    let desktop: boolean | null = null;
    let running: { runId: number; generation: number; several: boolean } | null = null;
    let renewedAt = 0;
    let toldAt = 0;
    /** The newest call worth showing: kept across the calls that aren't (a refused one). */
    let last: AiRunProgress["last"] = null;

    /** Every finished run waiting in the app, posted; the ones the server has (or refused for good) dropped there. */
    const post = async () => {
      const outcomes = (await aiLocalTake([])) ?? [];
      const posted: number[] = [];
      for (const o of outcomes) {
        try {
          await utils.client.aiPlanning.complete.mutate(o);
          posted.push(o.runId);
        } catch (e) {
          if (refusedForGood(e)) posted.push(o.runId);
        }
      }
      if (posted.length) await aiLocalTake(posted);
    };

    /** Posts what ended, then takes the next waiting run if this computer is free. One at a time. */
    const step = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          desktop ??= (await nativeInfo())?.desktop ?? false;
          if (!desktop) return;
          const status = await aiLocalDetect();
          const version = status?.program?.version;
          if (!status || !version) return;
          if (!reported) {
            reported = true;
            await utils.client.ai.me.reportDesktop.mutate({ version }).catch(() => undefined);
          }
          await post();
          if (status.running !== null || status.busy) return;
          running = null;
          // Without a standing consent the app asks first: only with someone here to answer.
          if (!status.consent && document.visibilityState !== "visible") return;
          const job = await utils.client.aiPlanning.claim.mutate();
          if (!job || stopped) return;
          running = { runId: job.runId, generation: job.generation, several: job.roots.length > 1 };
          renewedAt = Date.now();
          toldAt = 0;
          last = null;
          try {
            await aiLocalRun(job);
          } catch {
            running = null;
            await utils.client.aiPlanning.complete.mutate(refusedJob(job, Date.now())).catch(() => undefined);
          }
        } while (again && !stopped);
      } catch {
        // Offline or the app said no: the next event tries again.
      } finally {
        busy = false;
      }
    };

    handler = (type, data) => {
      const why = claimReason(type, data, running?.runId ?? null);
      if (why === "claim") void step();
      if (why === "stop" && running) void aiLocalCancel(running.runId);
    };
    const offDone = onNativeEvent<AiLocalEvent>("ai-local-done", e => {
      if (e.origin !== here) return;
      if (running?.runId === e.runId) running = null;
      void step();
    });
    const offProgress = onNativeEvent<AiLocalEvent>("ai-local-progress", e => {
      if (e.origin !== here || running?.runId !== e.runId) return;
      last = shownCall(e.last, running.several) ?? last;
      const now = Date.now();
      if (!progressDue(now, toldAt, renewedAt)) return;
      renewedAt = toldAt = now;
      const progress = { steps: e.calls, last };
      void utils.client.aiPlanning.renew.mutate({ runId: running.runId, generation: running.generation, progress }).catch(() => undefined);
    });
    const online = () => void step();
    window.addEventListener("online", online);
    void step();
    return () => {
      stopped = true;
      handler = null;
      offDone();
      offProgress();
      window.removeEventListener("online", online);
    };
  }, [allowed, utils]);
}
