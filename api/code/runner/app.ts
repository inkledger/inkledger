// The AI runner's HTTP side (docs/work/reference-code.md), built by api/ai-runner.ts: the server alone
// calls it, with the runner's token. A repository's host keys and a try of its access; the copies
// people read, and the readings over them.
import { timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { Hono } from "hono";
import type { Git } from "./git";
import type { Library, Place } from "./library";
import type { Lane, Queue } from "./queue";
import { createReadings, type ReadingsOptions, type UnitResult } from "./readings";
import { parseCodeCall, rulesIdOf, type CodeCall } from "../tools";
import {
  hostKeyFingerprint,
  hostKeyLine,
  hostKeysRequestSchema,
  leaveRequestSchema,
  moreRequestSchema,
  parseSync,
  readRequestSchema,
  repoTestSchema,
  RUNNER_PROTOCOL,
  type RunnerHealth,
  type ScannedHostKey,
} from "./protocol";

/** What reads a repository for whoever asked (codeTools.ts): the one place the tools come in. */
export type CodeTools = {
  /** One tool over one repository, reading only what `place` gives; stops, git too, when the signal says so, and is over only then. A ReadingStopped is a refusal (readings.ts) */
  run(place: Place, call: CodeCall, signal: AbortSignal): Promise<UnitResult>;
  /** Several repositories' answers in one */
  compose: ReadingsOptions["compose"];
  /** Whether a call goes through a lot (a text in the whole history) */
  weight(call: CodeCall): Lane;
  /** How many times a call goes through what it reads (once, unless it says) */
  passes?(call: CodeCall): number;
};

export type RunnerAppOptions = {
  token: string;
  git: Git;
  /** How long a reading holds its request before it leaves a ticket (readings.ts) */
  holdMs?: number;
  /** The copies people read (library.ts) */
  library?: Library;
  /** How they are read; without, /code/read answers nothing */
  tools?: CodeTools;
  /** Whose turn it is (else as many places as the machine's cores allow, readings.ts) */
  queue?: Queue;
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
  const { library, tools } = o;
  const readings =
    library && tools
      ? createReadings({
          locate: library.locate,
          run: (unit, signal) => library.reads(unit.source, unit.at, (place) => tools.run(place, unit.call, signal)),
          compose: (call, results, about) => tools.compose(call, results, about),
          weight: (call) => tools.weight(call),
          passes: (call) => tools.passes?.(call) ?? 1,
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
  const GOES_ON = new Set(["/health", "/code/state", "/code/more", "/code/leave"]);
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

  app.get("/health", (c) => c.json<RunnerHealth>({ ok: true, protocol: RUNNER_PROTOCOL, readings: readings?.load() }));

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

  // The copies people read: which there are (looked at in the background), how they stand.
  app.post("/code/sync", async (c) => {
    const asked = parseSync(await c.req.json().catch(() => null));
    if (!asked || !o.library) return c.json({ error: "bad request" }, 400);
    for (const r of asked.refused) console.warn(`[ai-runner] repository ${r.id}: not valid, left aside (${r.fields})`);
    return c.json({ ...(await o.library.sync(asked.req)), refused: asked.refused.map((r) => r.id) });
  });
  app.get("/code/state", async (c) => (o.library ? c.json(await o.library.state()) : c.json({ error: "bad request" }, 400)));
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

  return { app, stop, /** Now and then, for what nobody comes back for (readings.ts) */ sweep: () => readings?.sweep() };
}
