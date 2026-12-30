// The server's side of the AI runner (docs/work/ai-layer.md §4, batch 6): AI_RUNNER_URL and
// AI_RUNNER_TOKEN set, issue planning paid with an API key runs there. Nothing here imports the
// runner's own code (git, the Agent SDK): the server image stays as it is (api/code/runner/graph.test.ts).
import { env } from "../../lib/env";
import { readAnswerSchema, RUNNER_PROTOCOL_COPIES, toolAnswerSchema, type CallRequest, type CollectRequest, type HostKeysRequest, type LeaveRequest, type MoreRequest, type ReadAnswer, type ReadRequest, type RepoTest, type RepoTestAnswer, type RunnerEvent, type RunnerHealth, type RunnerJob, type ScannedHostKey, type SyncAnswer, type SyncRequest } from "./protocol";

/** The runner can't take the request now: down or unreachable, at its limit, or refusing this server's token. */
export class RunnerUnavailable extends Error {
  readonly kind: "unreachable" | "busy" | "refused";
  constructor(kind: "unreachable" | "busy" | "refused", detail = "") {
    super(`AI runner ${kind}${detail ? ": " + detail : ""}`);
    this.kind = kind;
  }
}

/** What a reading answers: its text, why not, or a ticket for later. */
export type CallAnswer = ReturnType<typeof toolAnswerSchema.parse>;

export type RunnerClient = {
  health(): Promise<RunnerHealth | null>;
  /** One job to its outcome; progress lines are passed on as they come. */
  run(job: RunnerJob, o: { signal: AbortSignal; onProgress?: (e: Extract<RunnerEvent, { type: "progress" }>) => Promise<void> }): Promise<Extract<RunnerEvent, { type: "done" | "failed" }>>;
  hostKeys(req: HostKeysRequest): Promise<ScannedHostKey[]>;
  test(repo: RepoTest): Promise<RepoTestAnswer>;
  /** Which repositories people may read: answered at once, looked at in the background */
  sync(req: SyncRequest): Promise<SyncAnswer>;
  copies(): Promise<SyncAnswer>;
  /** One tool over a repository's copy */
  call(req: CallRequest): Promise<CallAnswer>;
  /** An answer that wasn't ready, by its ticket */
  collect(req: CollectRequest): Promise<CallAnswer>;
  /** One tool over the repositories a reading touches: its answer, or a ticket for it. `signal`: whoever asked left; the runner then stops what only they waited for. */
  read(req: ReadRequest, o?: { signal?: AbortSignal }): Promise<ReadAnswer>;
  /** That answer, or its next part, by its ticket. Given up on, it can be asked for again: only `leave` leaves it. */
  more(req: MoreRequest, o?: { signal?: AbortSignal }): Promise<ReadAnswer>;
  leave(req: LeaveRequest): Promise<void>;
};

/** The runner answers a reading within its hold (20 s, readings.ts), with a ticket if it isn't ready: well past that it isn't there. */
const READ_MS = 60_000;

export function runnerClientFor(cfg: { url: string; token: string }): RunnerClient {
  const call = async (path: string, init: RequestInit & { timeoutMs?: number }): Promise<Response> => {
    const signals = [init.signal, init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : null].filter((s): s is AbortSignal => Boolean(s));
    let res: Response;
    try {
      res = await fetch(cfg.url + path, { ...init, signal: signals.length ? AbortSignal.any(signals) : undefined, headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" } });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw new RunnerUnavailable("unreachable", e instanceof Error ? e.message : String(e));
    }
    if (res.status === 401) throw new RunnerUnavailable("refused");
    if (res.status === 503) throw new RunnerUnavailable("busy");
    if (!res.ok) throw new RunnerUnavailable("unreachable", `HTTP ${res.status}`);
    return res;
  };
  return {
    async health() {
      try {
        const body: unknown = await (await call("/health", { method: "GET", timeoutMs: 3_000 })).json();
        return typeof body === "object" && body !== null && "ok" in body && body.ok === true ? (body as RunnerHealth) : null;
      } catch {
        return null;
      }
    },
    async run(job, o) {
      const res = await call("/jobs", { method: "POST", body: JSON.stringify(job), signal: o.signal });
      if (!res.body) throw new RunnerUnavailable("unreachable", "no answer");
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (e) {
          if (o.signal.aborted) throw e;
          throw new RunnerUnavailable("unreachable", "cut off");
        }
        if (chunk.done) break;
        buffer += chunk.value;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const e = JSON.parse(line) as RunnerEvent;
          // Kept before the next line is read: steps land in order, the last one last.
          if (e.type === "progress") await o.onProgress?.(e);
          else return e;
        }
      }
      throw new RunnerUnavailable("unreachable", "ended without an outcome");
    },
    async hostKeys(req) {
      const body = (await (await call("/hostkeys", { method: "POST", body: JSON.stringify(req), timeoutMs: 30_000 })).json()) as { keys: ScannedHostKey[] };
      return body.keys;
    },
    async sync(req) {
      return (await (await call("/code/sync", { method: "POST", body: JSON.stringify(req), timeoutMs: 60_000 })).json()) as SyncAnswer;
    },
    async copies() {
      return (await (await call("/code/state", { method: "GET", timeoutMs: 30_000 })).json()) as SyncAnswer;
    },
    async call(req) {
      return toolAnswerSchema.parse(await (await call("/code/call", { method: "POST", body: JSON.stringify(req), timeoutMs: 60_000 })).json());
    },
    async collect(req) {
      return toolAnswerSchema.parse(await (await call("/code/collect", { method: "POST", body: JSON.stringify(req), timeoutMs: 60_000 })).json());
    },
    async read(req, o) {
      return readAnswerSchema.parse(await (await call("/code/read", { method: "POST", body: JSON.stringify(req), signal: o?.signal, timeoutMs: READ_MS })).json());
    },
    async more(req, o) {
      return readAnswerSchema.parse(await (await call("/code/more", { method: "POST", body: JSON.stringify(req), signal: o?.signal, timeoutMs: READ_MS })).json());
    },
    async leave(req) {
      await (await call("/code/leave", { method: "POST", body: JSON.stringify(req), timeoutMs: 10_000 })).json();
    },
    async test(repo) {
      return (await (await call("/test", { method: "POST", body: JSON.stringify(repo), timeoutMs: 60_000 })).json()) as RepoTestAnswer;
    },
  };
}

let fromEnv: RunnerClient | null | undefined;
let override: RunnerClient | null | undefined;

/** The runner this server uses: AI_RUNNER_URL and AI_RUNNER_TOKEN, or a test's; null when none is set up. */
export function currentRunner(): RunnerClient | null {
  if (override !== undefined) return override;
  if (fromEnv === undefined) fromEnv = env.aiRunnerUrl && env.aiRunnerToken ? runnerClientFor({ url: env.aiRunnerUrl, token: env.aiRunnerToken }) : null;
  return fromEnv;
}

/** Tests: a runner of their own (null: none), undefined back to the environment's. */
export function useRunnerForTests(client: RunnerClient | null | undefined): void {
  override = client;
  health = null;
  copiesSeen = null;
}

let health: { at: number; ok: boolean } | null = null;
const HEALTH_TTL_MS = 30_000;

/** Whether the runner answers (asked at most every 30 s): "off" when none is set up. */
export async function runnerState(now = Date.now()): Promise<"ok" | "down" | "off"> {
  // Runs go to the runner from the worker only: a web replica has no view of it worth saying.
  if (!env.runsBackground) return "off";
  const runner = currentRunner();
  if (!runner) return "off";
  if (!health || now - health.at > HEALTH_TTL_MS) health = { at: now, ok: (await runner.health()) !== null };
  return health.ok ? "ok" : "down";
}

/** What a job just showed about the runner (it answered, or not), kept for the next health question. */
export function noteRunner(ok: boolean, now = Date.now()): void {
  health = { at: now, ok };
}

/** The runner as the copies people read need it: ready, none set up, not answering, or older than they are. */
export type CopiesState = "ok" | "off" | "down" | "outdated";
let copiesSeen: { at: number; state: CopiesState } | null = null;

/** Whether this process can read copies through the runner now (any role: every node reaches it), asked at most every 30 s. */
export async function copiesState(now = Date.now()): Promise<CopiesState> {
  const runner = currentRunner();
  if (!runner) return "off";
  // One that answered is trusted for a while; one that didn't is asked again soon.
  if (copiesSeen && now - copiesSeen.at < (copiesSeen.state === "ok" ? HEALTH_TTL_MS : 5_000)) return copiesSeen.state;
  const said = await runner.health();
  const state: CopiesState = said === null ? "down" : said.protocol < RUNNER_PROTOCOL_COPIES ? "outdated" : "ok";
  copiesSeen = { at: now, state };
  return state;
}
