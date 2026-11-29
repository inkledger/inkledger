import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

describe("the write lease", () => {
  const saved = { leaseMs: 0, beatMs: 0 };

  beforeAll(async () => {
    await (await import("./connection")).resetDbForTests();
    const { writeLeaseTiming } = await import("./writeLease");
    Object.assign(saved, writeLeaseTiming);
    Object.assign(writeLeaseTiming, { leaseMs: 400, beatMs: 100 });
  });
  afterAll(async () => Object.assign((await import("./writeLease")).writeLeaseTiming, saved));

  it("is kept while a write outlasts it: another process never takes it meanwhile", async () => {
    const { q } = await import("./connection");
    const { withWriteLease } = await import("./writeLease");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('lease', 'Lease', 1) RETURNING id");
    // Another process tries the way acquire() does: it wins only an expired lease.
    const tries: boolean[] = [];
    const other = async () => {
      const now = Date.now();
      const got = await q<{ holder: string }>(
        "INSERT INTO write_leases (user_id, holder, expires_at) VALUES (?, 'other', ?) ON CONFLICT (user_id) DO UPDATE SET holder = 'other', expires_at = excluded.expires_at WHERE write_leases.expires_at < ? RETURNING holder",
        u.id,
        now + 400,
        now,
      );
      tries.push(got[0]?.holder === "other");
    };
    const expiresAt = async () => Number((await q<{ at: number }>("SELECT expires_at AS at FROM write_leases WHERE user_id = ?", u.id))[0]?.at);
    // The beat's clock only, moved by the test: twelve beats, three times the lease. The database keeps its real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.now() });
    try {
      await withWriteLease(u.id, async () => {
        for (let i = 0; i < 12; i++) {
          vi.advanceTimersByTime(100);
          const renewed = Date.now() + 400;
          await other();
          // The beat's write went to the database first, which answers in order.
          expect(await expiresAt()).toBe(renewed);
        }
      });
    } finally {
      vi.useRealTimers();
    }
    expect(tries).toHaveLength(12);
    expect(tries.some(Boolean)).toBe(false);
  });
});
