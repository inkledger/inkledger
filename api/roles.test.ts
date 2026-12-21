// The background jobs by role (api/roles.ts): "all" runs them at once, "web" and "canary" never, a
// worker only while it holds the lease, so two workers during a deploy never run them together.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

beforeAll(async () => {
  await (await import("./queries/connection")).resetDbForTests();
});
afterEach(() => vi.useRealTimers());

/** Jobs that only count: started, stopped, and how many run now. */
function counted() {
  const c = { starts: 0, stops: 0, live: 0 };
  const jobs = () => {
    c.starts++;
    c.live++;
    return () => {
      c.stops++;
      c.live--;
      return Promise.resolve();
    };
  };
  return { c, jobs };
}

/** A worker whose looks at the lease can be waited on, one after the other. */
async function worker(holder: string, jobs: () => () => Promise<void>, now: () => number = Date.now, take?: (name: string, holder: string) => Promise<boolean>) {
  const { startBackground } = await import("./roles");
  const looks: boolean[] = [];
  let waiting: ((held: boolean) => void) | null = null;
  const stop = startBackground({ role: "worker", holder, jobs, now, ...(take ? { take } : {}), onLook: (held) => (waiting ? (waiting(held), (waiting = null)) : looks.push(held)) });
  const look = () => (looks.length > 0 ? Promise.resolve(looks.shift()!) : new Promise<boolean>((resolve) => (waiting = resolve)));
  return { stop, look };
}

describe("background jobs by role", () => {
  it("all: at once, no lease; web and canary: never", async () => {
    const { startBackground } = await import("./roles");
    const { backgroundBeat } = await import("./lib/jobLeases");
    const { c, jobs } = counted();
    const stop = startBackground({ role: "all", jobs });
    expect(c.live).toBe(1);
    for (const role of ["web", "canary"] as const) await startBackground({ role, jobs })();
    expect(c.starts).toBe(1);
    await stop();
    expect(c.live).toBe(0);
    expect(await backgroundBeat()).toBeNull();
  });

  it("two workers (a deploy): one runs the jobs; stopped, the other takes them at its next beat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { BEAT_MS } = await import("./roles");
    const { backgroundBeat } = await import("./lib/jobLeases");
    const a = counted();
    const b = counted();
    const old = await worker("old", a.jobs);
    expect(await old.look()).toBe(true);
    const next = await worker("new", b.jobs);
    expect(await next.look()).toBe(false);
    expect([a.c.live, b.c.live]).toEqual([1, 0]);
    expect((await backgroundBeat())?.holder).toBe("old");
    // Beats go on: the old one renews, the new one keeps waiting.
    vi.advanceTimersByTime(BEAT_MS);
    expect(await old.look()).toBe(true);
    expect(await next.look()).toBe(false);
    await old.stop();
    expect(a.c.live).toBe(0);
    vi.advanceTimersByTime(BEAT_MS);
    expect(await next.look()).toBe(true);
    expect([a.c.starts, b.c.starts, b.c.live]).toEqual([1, 1, 1]);
    await next.stop();
    expect(await backgroundBeat()).toBeNull();
  });

  it("a worker that died (its lease ran out) is replaced at once; one whose lease was taken stops its jobs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { BEAT_MS } = await import("./roles");
    const { q } = await import("./queries/connection");
    const now = Date.now();
    await q("INSERT INTO job_leases (name, holder, until, beat_at) VALUES ('background', 'dead', ?, ?)", now - 1, now - 91_000);
    const a = counted();
    const w = await worker("alive", a.jobs);
    expect(await w.look()).toBe(true);
    expect(a.c.live).toBe(1);
    // Another took the lease meanwhile (this one stalled past its end): at its next beat it stops.
    await q("UPDATE job_leases SET holder = 'intruder', until = ? WHERE name = 'background'", now + 10 * 60_000);
    vi.advanceTimersByTime(BEAT_MS);
    expect(await w.look()).toBe(false);
    expect(a.c).toEqual({ starts: 1, stops: 1, live: 0 });
    await w.stop();
    // Not its lease: left to its holder.
    expect((await q<{ holder: string }>("SELECT holder FROM job_leases"))[0].holder).toBe("intruder");
    await q("DELETE FROM job_leases");
  });

  it("a worker that cannot renew its lease stops its jobs before the lease runs out (never two at once)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { BEAT_MS } = await import("./roles");
    const { LEASE_MS } = await import("./lib/jobLeases");
    const { closeDb, resetDbForTests } = await import("./queries/connection");
    let t = 1_000;
    const a = counted();
    const w = await worker("cut-off", a.jobs, () => t);
    expect(await w.look()).toBe(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await closeDb();
    try {
      // Unrenewed for less than a lease minus a beat: the jobs go on.
      t += BEAT_MS;
      vi.advanceTimersByTime(BEAT_MS);
      expect(await w.look()).toBe(true);
      expect(a.c.live).toBe(1);
      // Past it: stopped here, before another worker may take the lease (at LEASE_MS).
      t += LEASE_MS - 2 * BEAT_MS;
      vi.advanceTimersByTime(BEAT_MS);
      expect(await w.look()).toBe(false);
      expect(a.c).toEqual({ starts: 1, stops: 1, live: 0 });
      await w.stop();
    } finally {
      warn.mockRestore();
      await resetDbForTests();
    }
  });
});

describe("a lease call that never answers", () => {
  it("counts as unrenewed: the jobs stop before the lease runs out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const { BEAT_MS } = await import("./roles");
    let t = 1_000;
    let answers = true;
    const take = () => (answers ? Promise.resolve(true) : new Promise<boolean>(() => undefined));
    const a = counted();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const w = await worker("hung", a.jobs, () => t, take);
      expect(await w.look()).toBe(true);
      answers = false;
      t += BEAT_MS;
      await vi.advanceTimersByTimeAsync(BEAT_MS);
      t += BEAT_MS;
      await vi.advanceTimersByTimeAsync(BEAT_MS);
      expect(await w.look()).toBe(false);
      expect(a.c).toEqual({ starts: 1, stops: 1, live: 0 });
      const stopping = w.stop();
      await vi.advanceTimersByTimeAsync(BEAT_MS);
      await stopping;
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the licence renewal at start", () => {
  it("a failed read of when it last ran is said, never left unhandled", async () => {
    const settings = await import("./lib/serverSettings");
    const { renewWhenDue } = await import("./roles");
    const read = vi.spyOn(settings, "getServerSetting").mockRejectedValueOnce(new Error("connection reset"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const renew = vi.fn();
    try {
      await expect(renewWhenDue(renew)).resolves.toBeUndefined();
      expect(renew).not.toHaveBeenCalled();
      expect(warn.mock.calls.flat().join(" ")).toContain("connection reset");
    } finally {
      read.mockRestore();
      warn.mockRestore();
    }
  });
});
