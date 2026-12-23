// Notifications between the processes sharing one database (docs/self-hosting.md "Behind nginx"):
// Postgres LISTEN/NOTIFY on a connection of its own, kept open (reconnected with a backoff, every
// channel listened to again; onReconnect hooks then run, as whatever was sent meanwhile is lost).
// A single process (role "all") and the tests (PGlite) need no one else to hear: a notification is
// delivered in this process, at once, as before.
import pg from "pg";
import { env } from "./env";

/** What a notification channel's handler gets: the payload sent. */
type Handler = (payload: string) => void;

/** The connection the bus listens and notifies on (a pg.Client; a stand-in in tests). */
export type ListenClient = {
  connect(): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<unknown>;
  on(event: "notification", fn: (m: { channel: string; payload?: string }) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "end", fn: () => void): unknown;
  end(): Promise<unknown>;
};

/** How a bus carries notifications: in this process, or through Postgres. */
export type Transport = {
  notify(channel: string, payload: string): void;
  /** A channel now handled: listened to on the connection (no-op in process) */
  listen(channel: string): void;
  close(): Promise<void>;
  /** Listening now (a Postgres bus): the Cluster page's "live events" per process */
  up?(): boolean;
};

/** Postgres refuses a NOTIFY payload of 8000 bytes or more: anything bigger is sent as less (userEvents). */
export const NOTIFY_MAX_BYTES = 7_500;

/** Channel names are ours, fixed: plain identifiers only (they are written into LISTEN). */
const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;
/** Notifications waiting for the connection, at most: past it the oldest go (a reconnect resyncs anyway). */
const MAX_QUEUED = 1_000;

export type PgBusOptions = {
  client: () => ListenClient;
  deliver: (channel: string, payload: string) => void;
  channels: () => Iterable<string>;
  onReconnect: () => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  warn?: (message: string) => void;
};

/**
 * A Postgres bus: one connection, LISTEN on every channel handled, notifications sent on the same
 * connection one after the other (in order: two events of a user never swap). Lost, it reconnects
 * after a backoff (doubling up to maxBackoffMs) and listens again; the hook then says the gap.
 */
export function createPgBus(o: PgBusOptions): Transport {
  const minMs = o.minBackoffMs ?? 500;
  const maxMs = o.maxBackoffMs ?? 30_000;
  const warn = o.warn ?? ((m: string) => console.warn(`[pg-listen] ${m}`));
  let client: ListenClient | null = null;
  let connecting: Promise<void> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let everUp = false;
  let closed = false;
  const queue: { channel: string; payload: string }[] = [];
  let sending = false;

  const lost = (c: ListenClient, why: string) => {
    if (client !== c || closed) return;
    client = null;
    warn(`connection lost (${why}): listening again shortly`);
    void c.end().catch(() => undefined);
    later();
  };

  const later = () => {
    if (closed || retry) return;
    const wait = Math.min(maxMs, minMs * 2 ** Math.min(failures, 20));
    failures++;
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, wait);
    retry.unref?.();
  };

  const connect = (): Promise<void> => {
    // Already listening (a notify or listen racing a reconnect): never a second connection.
    if (client) return Promise.resolve();
    return (connecting ??= (async () => {
      const c = o.client();
      c.on("notification", (m) => {
        if (client === c) o.deliver(m.channel, m.payload ?? "");
      });
      c.on("error", (e) => lost(c, e.message));
      c.on("end", () => lost(c, "ended"));
      try {
        await c.connect();
        // Channels handled meanwhile (a module imported while connecting) are listened to as well.
        const listened = new Set<string>();
        for (let more = [...o.channels()]; more.length > 0; more = [...o.channels()].filter((ch) => !listened.has(ch))) {
          for (const ch of more) {
            await c.query(`LISTEN ${ch}`);
            listened.add(ch);
          }
        }
      } catch (e) {
        void c.end().catch(() => undefined);
        if (!closed) warn(`cannot listen: ${e instanceof Error ? e.message : String(e)}`);
        later();
        return;
      }
      if (closed) {
        void c.end().catch(() => undefined);
        return;
      }
      client = c;
      // Up after failed tries (the first connection included): whatever was sent meanwhile is lost, as after a drop.
      const missed = everUp || failures > 0;
      failures = 0;
      // Up before its retry was due (a notify opened it): the retry is not needed any more.
      if (retry) clearTimeout(retry);
      retry = null;
      everUp = true;
      if (missed) o.onReconnect();
      void flush();
    })().finally(() => {
      connecting = null;
    }));
  };

  const flush = async () => {
    if (sending) return;
    sending = true;
    try {
      while (queue.length > 0 && client && !closed) {
        const next = queue[0];
        try {
          await client.query("SELECT pg_notify($1, $2)", [next.channel, next.payload]);
          queue.shift();
        } catch (e) {
          warn(`notify ${next.channel}: ${e instanceof Error ? e.message : String(e)}`);
          // Refused by the database (a payload too big, say): sent again it would be refused again
          // and hold up everything after it, so it goes. The connection lost: the connection's own
          // error/end handlers reconnect, and what is queued waits for it.
          if (refusedByDb(e)) {
            queue.shift();
            continue;
          }
          return;
        }
      }
    } finally {
      sending = false;
    }
    if (queue.length > 0 && client && !closed) void flush();
  };

  return {
    up: () => client !== null && !closed,
    notify(channel, payload) {
      if (closed) return;
      queue.push({ channel, payload });
      if (queue.length > MAX_QUEUED) queue.splice(0, queue.length - MAX_QUEUED);
      if (client) void flush();
      else void connect();
    },
    listen(channel) {
      if (closed) return;
      const c = client;
      if (c) void c.query(`LISTEN ${channel}`).catch((e: unknown) => warn(`listen ${channel}: ${String(e)}`));
      else void connect();
    },
    async close() {
      closed = true;
      if (retry) clearTimeout(retry);
      retry = null;
      const c = client;
      client = null;
      queue.length = 0;
      await c?.end().catch(() => undefined);
    },
  };
}

/**
 * An error Postgres answered about the statement itself (a SQLSTATE), not about the connection:
 * class 08 is a connection exception, 57 an operator's intervention (a terminated backend, a shutdown).
 */
export function refusedByDb(e: unknown): boolean {
  const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && !code.startsWith("08") && !code.startsWith("57");
}

/** Splits a list into JSON arrays each under `maxBytes` (a NOTIFY payload's limit). */
export function chunked(items: readonly number[], maxBytes = NOTIFY_MAX_BYTES): string[] {
  const out: string[] = [];
  let part: number[] = [];
  for (const item of items) {
    if (part.length > 0 && Buffer.byteLength(JSON.stringify([...part, item])) > maxBytes) {
      out.push(JSON.stringify(part));
      part = [];
    }
    part.push(item);
  }
  if (part.length > 0) out.push(JSON.stringify(part));
  return out;
}

/** In this process only: delivered at once (role "all", the tests). */
export function createLocalBus(deliver: (channel: string, payload: string) => void): Transport {
  return {
    notify: (channel, payload) => deliver(channel, payload),
    listen: () => undefined,
    close: () => Promise.resolve(),
  };
}

const handlers = new Map<string, Set<Handler>>();
const reconnectHooks = new Set<() => void>();

function deliver(channel: string, payload: string): void {
  for (const h of handlers.get(channel) ?? []) {
    try {
      h(payload);
    } catch (e) {
      // One failing handler never stops the others.
      console.warn(`[pg-listen] ${channel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function reconnected(): void {
  for (const h of reconnectHooks) {
    try {
      h();
    } catch (e) {
      console.warn(`[pg-listen] reconnect hook: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Whether notifications go through Postgres: several processes share the database (a role other than "all"). */
export const viaPostgres = (role = env.role, url = env.databaseUrl): boolean =>
  role !== "all" && !process.env.VITEST && url !== ":memory:" && !url.startsWith("pglite:");

const poolMax = (): number => {
  const n = Number(process.env.PG_POOL_MAX);
  return Number.isInteger(n) && n > 0 ? n : 10;
};

/** The pool size per process (PG_POOL_MAX, default 10; a cluster sets fewer per replica). */
export const PG_POOL_MAX = poolMax();

let transport: Transport | null = null;
const current = (): Transport =>
  (transport ??= viaPostgres()
    ? createPgBus({
        // Named, so an operator (or scripts/cluster-test.mjs) can tell each process's listening connection.
        client: () => new pg.Client({ connectionString: env.databaseUrl, application_name: `ikl-listen-${process.pid}` }),
        deliver,
        channels: () => handlers.keys(),
        onReconnect: reconnected,
      })
    : createLocalBus(deliver));

/** Handles a channel's notifications (from every process, this one included) until the returned function is called. */
export function listen(channel: string, fn: Handler): () => void {
  if (!CHANNEL.test(channel)) throw new Error(`Not a channel name: ${channel}`);
  const set = handlers.get(channel) ?? new Set<Handler>();
  const first = set.size === 0;
  set.add(fn);
  handlers.set(channel, set);
  if (first) current().listen(channel);
  return () => {
    set.delete(fn);
    if (set.size === 0) handlers.delete(channel);
  };
}

/** Tells every process (this one included); fire-and-forget, a failure is logged, never thrown. */
export function notify(channel: string, payload: string): void {
  if (!CHANNEL.test(channel)) throw new Error(`Not a channel name: ${channel}`);
  current().notify(channel, payload);
}

/** Runs after the connection came back: whatever was notified meanwhile never arrived. */
export function onReconnect(fn: () => void): () => void {
  reconnectHooks.add(fn);
  return () => reconnectHooks.delete(fn);
}

/**
 * How this process hears the others: "local" (one process, nothing to hear), "up" (listening on
 * Postgres) or "down" (its connection lost, or not opened yet: nothing has been listened to).
 */
export function busState(): "local" | "up" | "down" {
  if (!viaPostgres()) return "local";
  return transport?.up?.() ? "up" : "down";
}

/** Closes the connection (closeDb); handlers stay, and the next notify or listen opens it again. */
export async function closeListener(): Promise<void> {
  const t = transport;
  transport = null;
  await t?.close();
}
