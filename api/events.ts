import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { streamSSE } from "hono/streaming";
import { restUser } from "./context";
import type { Hello } from "@contracts/liveEvents";
import { currentRun, lastSeq, missedSince, subscribe, type Sent } from "./lib/userEvents";
import { isShuttingDown } from "./lib/shutdown";
import { serverBuild } from "./lib/appBuild";
import { serverVersion } from "./lib/version";

/** A comment line now and then keeps proxies (and the browser) from closing an idle stream. */
const KEEPALIVE_MS = 25_000;

/**
 * GET /api/events: the signed-in user's changes as server-sent events (a
 * timer started on another device, …), so open pages refresh at once. Only
 * names what changed; the data comes from the usual queries. First event:
 * `hello` with the server's build (a page from an older one reloads).
 */
export function registerEventRoutes(app: Hono<{ Bindings: HttpBindings }>) {
  app.get("/api/events", async (c) => {
    const who = await restUser(c.req.raw);
    if (!("user" in who)) return c.json({ error: who.error }, who.status);
    if (isShuttingDown()) return c.json({ error: "Shutting down" }, 503);
    const userId = who.user.id;
    c.header("Cache-Control", "no-store");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let done: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => (done = resolve));
      const end = ended.then(() => "end" as const);
      const queue: Sent[] = [];
      let wake: () => void = () => undefined;
      const unsubscribe = subscribe(
        userId,
        (e) => {
          queue.push(e);
          wake();
        },
        () => done(),
      );
      stream.onAbort(() => done());
      // The session can end while the stream is open (signed out, turned off, a reset):
      // then nothing more goes out, and the stream closes.
      const signedIn = async () => {
        const now = await restUser(c.req.raw);
        return "user" in now && now.user.id === userId;
      };
      try {
        // A page reconnecting with the id of the last event it got catches up on what it missed;
        // when that can't be told, `resync` tells it to refetch everything it shows.
        const lastId = c.req.header("last-event-id");
        const missed = lastId ? missedSince(userId, lastId) : [];
        await stream.writeSSE({
          event: "hello",
          // Caught up from its own id: until the missed events arrive, that is where it is.
          id: lastId && missed ? lastId : `${currentRun()}:${lastSeq(userId)}`,
          data: JSON.stringify({ build: serverBuild() ?? null, version: serverVersion(), serverNow: Date.now(), resync: missed === null } satisfies Hello),
        });
        const queued = new Set(queue.filter(s => !s.ephemeral).map(s => s.seq));
        queue.push(...(missed ?? []).filter(s => !queued.has(s.seq)));
        queue.sort((a, b) => a.seq - b.seq);
        while (!stream.aborted && !stream.closed) {
          // What arrived while writing goes out before waiting again.
          if (queue.length > 0) {
            if (!(await signedIn())) break;
            for (const s of queue.splice(0)) {
              const data = JSON.stringify(s.origin ? { ...s.e, origin: s.origin } : s.e);
              // Ephemeral: no id, so the page's last id (what it catches up from) stays where it was.
              await stream.writeSSE(s.ephemeral ? { event: s.e.type, data } : { event: s.e.type, id: `${currentRun()}:${s.seq}`, data });
            }
          }
          let keepalive: ReturnType<typeof setTimeout> | undefined;
          const next = await Promise.race([
            end,
            new Promise<"tick">((resolve) => {
              keepalive = setTimeout(() => resolve("tick"), KEEPALIVE_MS);
              keepalive.unref();
            }),
            new Promise<"event">((resolve) => {
              wake = () => resolve("event");
              if (queue.length > 0) resolve("event");
            }),
          ]);
          clearTimeout(keepalive);
          if (next === "end") break;
          if (next === "tick") {
            if (!(await signedIn())) break;
            await stream.write(": keepalive\n\n");
          }
        }
      } finally {
        unsubscribe();
      }
    });
  });
}
