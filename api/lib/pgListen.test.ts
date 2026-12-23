import { afterEach, describe, expect, it, vi } from "vitest";
import { chunked, createLocalBus, createPgBus, NOTIFY_MAX_BYTES, refusedByDb, viaPostgres, type ListenClient } from "./pgListen";

/** A stand-in for pg.Client: records its queries, fails to connect when told, can be dropped. */
class FakeClient implements ListenClient {
  queries: string[] = [];
  ended = false;
  private on_: { notification: ((m: { channel: string; payload?: string }) => void)[]; error: ((e: Error) => void)[]; end: (() => void)[] } = { notification: [], error: [], end: [] };
  private readonly refuse: boolean;
  /** The next pg_notify is answered with this error (once) */
  failNext: Error | null = null;
  constructor(refuse: boolean) {
    this.refuse = refuse;
  }
  connect() {
    return this.refuse ? Promise.reject(new Error("ECONNREFUSED")) : Promise.resolve();
  }
  query(text: string, params: unknown[] = []) {
    const fail = text.startsWith("SELECT pg_notify") ? this.failNext : null;
    if (fail) {
      this.failNext = null;
      return Promise.reject(fail);
    }
    this.queries.push(params.length ? `${text} ${JSON.stringify(params)}` : text);
    return Promise.resolve();
  }
  on(event: "notification" | "error" | "end", fn: never) {
    (this.on_[event] as unknown[]).push(fn);
    return this;
  }
  end() {
    this.ended = true;
    return Promise.resolve();
  }
  /** Postgres sending a notification this connection listens to. */
  hear(channel: string, payload: string) {
    for (const f of this.on_.notification) f({ channel, payload });
  }
  drop() {
    for (const f of this.on_.error) f(new Error("terminating connection"));
  }
  /** The connection ending (the server closed it) */
  close() {
    for (const f of this.on_.end) f();
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function bus(refusals: boolean[] = []) {
  const clients: FakeClient[] = [];
  const got: [string, string][] = [];
  let reconnects = 0;
  const warnings: string[] = [];
  const b = createPgBus({
    client: () => {
      const c = new FakeClient(refusals.shift() ?? false);
      clients.push(c);
      return c;
    },
    deliver: (ch, p) => got.push([ch, p]),
    channels: () => ["ikl_events", "ikl_hosts"],
    onReconnect: () => reconnects++,
    minBackoffMs: 100,
    maxBackoffMs: 1_000,
    warn: (m) => warnings.push(m),
  });
  return { b, clients, got, reconnects: () => reconnects, warnings };
}

afterEach(() => vi.useRealTimers());

describe("the Postgres bus", () => {
  it("listens on every channel, sends in order on the same connection, delivers what it hears", async () => {
    const t = bus();
    t.b.notify("ikl_events", "a");
    t.b.notify("ikl_events", "b");
    await flush();
    const [c] = t.clients;
    expect(c.queries).toEqual(["LISTEN ikl_events", "LISTEN ikl_hosts", 'SELECT pg_notify($1, $2) ["ikl_events","a"]', 'SELECT pg_notify($1, $2) ["ikl_events","b"]']);
    c.hear("ikl_events", "x");
    expect(t.got).toEqual([["ikl_events", "x"]]);
    expect(t.reconnects()).toBe(0);
    await t.b.close();
    expect(c.ended).toBe(true);
  });

  it("up only after its first tries failed: the hook told too (what was sent meanwhile is lost)", async () => {
    vi.useFakeTimers();
    const t = bus([true]);
    t.b.listen("ikl_events");
    await flush();
    expect(t.clients).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.clients).toHaveLength(2);
    expect(t.reconnects()).toBe(1);
    await t.b.close();
  });

  it("a dropped connection: reconnected after a backoff, listened to again, and the hook told", async () => {
    vi.useFakeTimers();
    const t = bus();
    t.b.listen("ikl_events");
    await flush();
    t.clients[0].drop();
    expect(t.clients[0].ended).toBe(true);
    await vi.advanceTimersByTimeAsync(99);
    expect(t.clients).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(t.clients).toHaveLength(2);
    expect(t.clients[1].queries).toEqual(["LISTEN ikl_events", "LISTEN ikl_hosts"]);
    expect(t.reconnects()).toBe(1);
    // An old connection's late notification is not delivered.
    t.clients[0].hear("ikl_events", "stale");
    t.clients[1].hear("ikl_events", "fresh");
    expect(t.got).toEqual([["ikl_events", "fresh"]]);
    await t.b.close();
  });

  it("the database unreachable: tries again with a growing wait (capped), queued notifications go out once back", async () => {
    vi.useFakeTimers();
    const t = bus([true, true, true]);
    t.b.notify("ikl_events", "queued");
    await flush();
    expect(t.clients).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(t.clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.clients).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(t.clients).toHaveLength(4);
    expect(t.clients[3].queries).toContain('SELECT pg_notify($1, $2) ["ikl_events","queued"]');
    // Up only after failed tries: what other replicas sent meanwhile is lost, so the hook is told once.
    expect(t.reconnects()).toBe(1);
    expect(t.warnings.filter((w) => w.startsWith("cannot listen"))).toHaveLength(3);
    await t.b.close();
  });

  it("a notify while a reconnect waits opens one connection, and the waiting retry opens none", async () => {
    vi.useFakeTimers();
    const t = bus();
    t.b.listen("ikl_events");
    await flush();
    t.clients[0].close();
    t.b.notify("ikl_events", "meanwhile");
    await flush();
    expect(t.clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(t.clients).toHaveLength(2);
    expect(t.reconnects()).toBe(1);
    expect(t.clients[1].queries).toContain('SELECT pg_notify($1, $2) ["ikl_events","meanwhile"]');
    await t.b.close();
  });

  it("a notification the database refuses is dropped, the ones after it still go out", async () => {
    const t = bus();
    t.b.listen("ikl_events");
    await flush();
    t.clients[0].failNext = Object.assign(new Error("payload string too long"), { code: "22023" });
    t.b.notify("ikl_events", "refused");
    t.b.notify("ikl_events", "next");
    await flush();
    expect(t.clients).toHaveLength(1);
    expect(t.clients[0].queries).toEqual(["LISTEN ikl_events", "LISTEN ikl_hosts", 'SELECT pg_notify($1, $2) ["ikl_events","next"]']);
    expect(t.warnings.some((w) => w.includes("payload string too long"))).toBe(true);
    await t.b.close();
  });

  it("errors: the statement's are refused, the connection's are not; lists split under the payload limit", () => {
    expect(refusedByDb({ code: "22023" })).toBe(true);
    expect(refusedByDb({ code: "57P01" })).toBe(false);
    expect(refusedByDb({ code: "08006" })).toBe(false);
    expect(refusedByDb({ code: "ECONNRESET" })).toBe(false);
    expect(refusedByDb(new Error("x"))).toBe(false);
    const ids = Array.from({ length: 3_000 }, (_, i) => 1_000_000_000_000 + i);
    const parts = chunked(ids);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => Buffer.byteLength(p) <= NOTIFY_MAX_BYTES)).toBe(true);
    expect(parts.flatMap((p) => JSON.parse(p) as number[])).toEqual(ids);
    expect(chunked([])).toEqual([]);
  });

  it("closed: no reconnect is left waiting", async () => {
    vi.useFakeTimers();
    const t = bus([true]);
    t.b.notify("ikl_events", "x");
    await flush();
    await t.b.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.clients).toHaveLength(1);
  });
});

describe("in one process", () => {
  it("delivers at once (role all, the tests), and never through Postgres", () => {
    const got: string[] = [];
    const b = createLocalBus((_, p) => got.push(p));
    b.notify("ikl_events", "now");
    expect(got).toEqual(["now"]);
    expect(viaPostgres("all", "postgres://x/y")).toBe(false);
    // Under the tests (VITEST) never, whatever the role.
    expect(viaPostgres("web", "postgres://x/y")).toBe(false);
    expect(NOTIFY_MAX_BYTES).toBeLessThan(8_000);
  });
});
