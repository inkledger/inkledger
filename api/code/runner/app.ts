// The AI runner's HTTP side (docs/work/ai-layer.md §4, batch 6), built by api/ai-runner.ts: the server
// alone calls it, with the runner's token. A job: each repository checked out into a fresh run folder
// (the deploy keys on disk only while git needs them), then Claude Code over that folder, its outcome
// streamed back as JSON lines with a heartbeat; the run folder goes whatever happens. A request that
// goes away (the server cancelled, or stopped) stops the run.
import { timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { Hono } from "hono";
import { runAgent, type AgentQuery } from "./agent";
import { GitFailure, type Git } from "./git";
import type { Library, Place } from "./library";
import { createPending } from "./pending";
import type { Lane, Queue } from "./queue";
import { createReadings, type ReadingsOptions, type UnitResult } from "./readings";
import { parseCodeCall, parseToolCall, rulesIdOf, type CodeCall } from "../tools";
import {
  callRequestSchema,
  collectRequestSchema,
  hostKeyFingerprint,
  hostKeyLine,
  hostKeysRequestSchema,
  leaveRequestSchema,
  moreRequestSchema,
  parseSync,
  readRequestSchema,
  repoTestSchema,
  runnerJobSchema,
  RUNNER_PROTOCOL,
  type RunnerEvent,
  type RunnerHealth,
  type ScannedHostKey,
} from "./protocol";

/** What reads a repository for whoever asked (files.ts, history.ts): the one place the tools come in. */
export type CodeTools = {
  /** One tool over one repository, reading only what `place` gives; stops, git too, when the signal says so, and is over only then. A ReadingStopped is a refusal (readings.ts) */
  run(place: Place, call: CodeCall, signal: AbortSignal): Promise<UnitResult>;
  /** Several repositories' answers in one */
  compose: ReadingsOptions["compose"];
  /** Whether a call goes through a lot (a text in the whole history) */
  weight(call: CodeCall): Lane;
};

export type RunnerAppOptions = {
  token: string;
  /** AI_REPOS_DIR: mirrors, keys and run folders */
  root: string;
  git: Git;
  query: AgentQuery;
  /** How long a reading holds its request before it leaves a ticket (pending.ts) */
  holdMs?: number;
  /** The copies people read (library.ts) */
  library?: Library;
  /** How they are read; without, /code/read answers nothing */
  tools?: CodeTools;
  /** Whose turn it is (else as many places as the machine's cores allow, readings.ts) */
  queue?: Queue;
  /** Jobs at once; more are refused as busy (the server tries again later) */
  capacity?: number;
  /** PATH Claude Code and git run with */
  path?: string;
  /** Only a test's stand-in for Anthropic */
  claudeApiUrl?: string | null;
  executable?: string | null;
  /** How often a job says it is alive while nothing else is said */
  heartbeatMs?: number;
  /** Told when a job is over and its run folder gone (the log; tests wait on it) */
  onJobEnd?: (runId: number) => void;
  /** How the database tools reach the server (a test's stand-in; else fetch) */
  dataFetch?: typeof fetch;
  /** ssh-keyscan, or a stand-in in tests */
  scan?: (req: { ip: string; port: number }) => Promise<string>;
};

const sameToken = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The host's keys as ssh-keyscan prints them (no config, a short timeout). */
export const keyscan = (req: { ip: string; port: number }): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile("ssh-keyscan", ["-T", "10", "-p", String(req.port), "-t", "ed25519,ecdsa,rsa", "--", req.ip], { timeout: 20_000, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }, (err, stdout) =>
      err && !stdout ? reject(new Error(err.message)) : resolve(String(stdout)),
    ),
  );

export function createRunnerApp(o: RunnerAppOptions) {
  const app = new Hono();
  const capacity = o.capacity ?? 2;
  const path = o.path ?? process.env.PATH ?? "/usr/bin:/bin";
  let running = 0;
  const pending = createPending({ holdMs: o.holdMs });
  const { library, tools } = o;
  const readings =
    library && tools
      ? createReadings({
          locate: library.locate,
          run: (unit, signal) => library.reads(unit.source, unit.at, (place) => tools.run(place, unit.call, signal)),
          compose: (call, results) => tools.compose(call, results),
          weight: (call) => tools.weight(call),
          queue: o.queue,
          holdMs: o.holdMs,
        })
      : null;
  /** Stopping: only what is under way goes on, and whoever waits for it may still come for it. */
  let stopping = false;
  let answering = 0;
  let answered: () => void = () => undefined;

  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), o.token)) return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  const GOES_ON = new Set(["/health", "/code/state", "/code/more", "/code/leave", "/code/collect"]);
  app.use("*", async (c, next) => {
    if (stopping && !GOES_ON.has(c.req.path)) return c.json({ error: "busy" }, 503);
    if (!c.req.path.startsWith("/code/")) return next();
    answering++;
    try {
      await next();
    } finally {
      answering--;
      if (answering === 0) answered();
    }
  });

  app.get("/health", (c) => c.json<RunnerHealth>({ ok: true, protocol: RUNNER_PROTOCOL, running, capacity }));

  app.post("/hostkeys", async (c) => {
    const req = hostKeysRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success) return c.json({ error: "bad request" }, 400);
    const out = await (o.scan ?? keyscan)(req.data).catch(() => "");
    const keys: ScannedHostKey[] = [];
    for (const line of out.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const key = line.split(" ").slice(1, 3).join(" ");
      if (hostKeyLine.safeParse(key).success && !keys.some((k) => k.key === key)) keys.push({ key, fingerprint: hostKeyFingerprint(key) });
    }
    return c.json({ keys });
  });

  app.post("/test", async (c) => {
    const req = repoTestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success) return c.json({ error: "bad request" }, 400);
    return c.json(await o.git.testAccess(req.data));
  });

  // The copies people read: which there are (looked at in the background), how they stand, and one tool over one of them.
  app.post("/code/sync", async (c) => {
    const asked = parseSync(await c.req.json().catch(() => null));
    if (!asked || !o.library) return c.json({ error: "bad request" }, 400);
    for (const r of asked.refused) console.warn(`[ai-runner] repository ${r.id}: not valid, left aside (${r.fields})`);
    return c.json({ ...(await o.library.sync(asked.req)), refused: asked.refused.map((r) => r.id) });
  });
  app.get("/code/state", async (c) => (o.library ? c.json(await o.library.state()) : c.json({ error: "bad request" }, 400)));
  app.post("/code/call", async (c) => {
    const req = callRequestSchema.safeParse(await c.req.json().catch(() => null));
    const call = req.success ? parseToolCall(req.data.tool, req.data.args) : null;
    if (!req.success || !call?.ok || !o.library) return c.json({ error: "bad request" }, 400);
    return c.json(await pending.start(req.data.repo.id, o.library.call({ ...req.data.repo, commit: req.data.commit, deny: req.data.deny, part: req.data.part }, call.call)));
  });
  app.post("/code/collect", async (c) => {
    const req = collectRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success) return c.json({ error: "bad request" }, 400);
    return c.json((await pending.collect(req.data.repositoryId, req.data.ticket)) ?? { ok: false, code: "ticketGone" });
  });

  // Reading over one or more repositories: a reading not ready while its request is held leaves a ticket.
  app.post("/code/read", async (c) => {
    const req = readRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success || !readings || req.data.sources.some((s) => rulesIdOf(s.deny) !== s.rulesId)) return c.json({ error: "bad request" }, 400);
    const call = parseCodeCall(req.data.tool, req.data.args);
    if (!call.ok) return c.json({ status: "refused", code: "badCall", key: null, detail: call.error.slice(0, 4_000) });
    return c.json(await readings.start(req.data, call.call, c.req.raw.signal));
  });
  app.post("/code/more", async (c) => {
    const req = moreRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success || !readings) return c.json({ error: "bad request" }, 400);
    return c.json(await readings.more(req.data));
  });
  app.post("/code/leave", async (c) => {
    const req = leaveRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!req.success || !readings) return c.json({ error: "bad request" }, 400);
    readings.leave(req.data);
    return c.json({ ok: true });
  });

  app.post("/jobs", async (c) => {
    const parsed = runnerJobSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad request" }, 400);
    if (running >= capacity) return c.json({ error: "busy" }, 503);
    const job = parsed.data;
    if (new Set(job.repos.map((r) => r.label)).size !== job.repos.length) return c.json({ error: "bad request" }, 400);
    running++;
    const abort = new AbortController();
    const gone = () => abort.abort("cancelled");
    c.req.raw.signal.addEventListener("abort", gone, { once: true });
    const timer = setTimeout(() => abort.abort("timeout"), job.timeoutMs);
    const encoder = new TextEncoder();
    let beat: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: async (ctl) => {
        let open = true;
        const say = (e: RunnerEvent) => {
          if (!open) return;
          try {
            ctl.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
          } catch {
            open = false;
          }
        };
        let phase: "fetch" | "agent" = "fetch";
        let turns = 0;
        beat = setInterval(() => say({ type: "progress", phase, turns }), o.heartbeatMs ?? 20_000);
        say({ type: "progress", phase, turns });
        try {
          say(await runJob(job, abort, (p, t) => ((phase = p), (turns = t), say({ type: "progress", phase: p, turns: t }))));
        } catch (e) {
          console.warn(`[ai-runner] run ${job.runId}: ${e instanceof Error ? e.message : String(e)}`);
          say({ type: "failed", code: "agent", repo: null, usage: null });
        } finally {
          clearInterval(beat);
          clearTimeout(timer);
          c.req.raw.signal.removeEventListener("abort", gone);
          running--;
          o.onJobEnd?.(job.runId);
          if (open) ctl.close();
        }
      },
      cancel: () => {
        abort.abort("cancelled");
        clearInterval(beat);
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  });

  /** One job, in a run folder of its own that goes when it ends. */
  async function runJob(job: typeof runnerJobSchema._output, abort: AbortController, progress: (phase: "fetch" | "agent", turns: number) => void): Promise<Extract<RunnerEvent, { type: "done" | "failed" }>> {
    await mkdir(join(o.root, "runs"), { recursive: true });
    const run = await mkdtemp(join(o.root, "runs", `run-${job.runId}-`));
    try {
      const dirs = { cwd: join(run, "repos"), home: join(run, "home"), tmp: join(run, "tmp") };
      await Promise.all([mkdir(dirs.cwd), mkdir(dirs.home), mkdir(dirs.tmp)]);
      const repos: { label: string; commit: string }[] = [];
      for (const repo of job.repos) {
        if (abort.signal.aborted) return { type: "failed", code: abort.signal.reason === "timeout" ? "timeout" : "cancelled", repo: null, usage: null };
        try {
          repos.push({ label: repo.label, commit: await o.git.checkout(repo, join(dirs.cwd, repo.label), job.deny) });
        } catch (e) {
          const code = e instanceof GitFailure && e.code !== "git" ? e.code : "repoUnreachable";
          // git's and ssh's own words, for whoever runs the runner (keys and tokens never reach them).
          console.warn(`[ai-runner] run ${job.runId}: ${repo.label}: ${e instanceof Error ? e.message : String(e)}`);
          return { type: "failed", code, repo: repo.label, usage: null };
        }
      }
      progress("agent", 0);
      const ended = await runAgent(job, dirs, { query: o.query, abort, path, claudeApiUrl: o.claudeApiUrl, executable: o.executable, onTurn: (t) => progress("agent", t), dataFetch: o.dataFetch });
      return ended.type === "done" ? { ...ended, repos } : ended;
    } finally {
      await rm(run, { recursive: true, force: true });
    }
  }

  /** Nothing new is taken; true once every reading under way was given to whoever waits for it, false if that took too long. */
  async function stop(withinMs: number): Promise<boolean> {
    stopping = true;
    library?.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), withinMs)));
    const over = (async () => {
      // A request still being answered may leave a ticket: looked at again until there is neither.
      for (;;) {
        await readings?.drained();
        if (answering === 0) return true as const;
        await new Promise<void>((r) => (answered = r));
      }
    })();
    return Promise.race([over, late]).finally(() => clearTimeout(timer));
  }

  return { app, running: () => running, stop, /** Now and then, for what nobody comes back for (readings.ts) */ sweep: () => readings?.sweep() };
}
