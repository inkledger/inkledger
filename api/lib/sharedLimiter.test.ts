// The security limits counted by every replica together (api/lib/sharedLimiter.ts): two limiters of
// one name stand for the same limit on two replicas.
import { beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
});

describe("shared rate limits", () => {
  it("hits on two replicas count together: a flood spread over them meets the one limit", async () => {
    const { createSharedLimiter } = await import("./sharedLimiter");
    const a = createSharedLimiter("login_test", 3, 60_000);
    const b = createSharedLimiter("login_test", 3, 60_000);
    const now = 1_000_000;
    expect(await a.hit("mario", now)).toBe(0);
    expect(await b.hit("mario", now)).toBe(0);
    expect(await a.hit("mario", now)).toBe(0);
    expect(await b.hit("mario", now + 1_000)).toBe(59);
    expect(await a.hit("mario", now + 1_000)).toBe(59);
    // Another key, another limiter name: counted apart.
    expect(await a.hit("luigi", now)).toBe(0);
    expect(await createSharedLimiter("other_test", 3, 60_000).hit("mario", now)).toBe(0);
    // The window over: from one again.
    expect(await b.hit("mario", now + 60_000)).toBe(0);
    // A reset (a right password) clears it for every replica.
    await a.hit("mario", now + 60_001);
    await a.hit("mario", now + 60_002);
    await b.reset("mario");
    expect(await a.hit("mario", now + 60_003)).toBe(0);
  });

  it("parallel hits never lose a count (one statement per hit)", async () => {
    const { createSharedLimiter } = await import("./sharedLimiter");
    const l = createSharedLimiter("burst_test", 10, 60_000);
    const waits = await Promise.all(Array.from({ length: 25 }, () => l.hit("ip", 5_000)));
    expect(waits.filter((w) => w === 0)).toHaveLength(10);
  });

  it("keys are stored hashed; ended windows are purged", async () => {
    const { createSharedLimiter, purgeRateLimits } = await import("./sharedLimiter");
    const { q } = await import("../queries/connection");
    await createSharedLimiter("hash_test", 3, 1_000).hit("203.0.113.9", 10_000);
    const rows = await q<{ key: string }>("SELECT key FROM rate_limits WHERE name = 'hash_test'");
    expect(rows).toHaveLength(1);
    expect(rows[0].key).not.toContain("203.0.113.9");
    expect(await purgeRateLimits(11_000)).toBeGreaterThan(0);
    expect(await q("SELECT key FROM rate_limits WHERE name = 'hash_test'")).toEqual([]);
  });

  it("the database failing: counted in this process (never let through unlimited)", async () => {
    const { createSharedLimiter } = await import("./sharedLimiter");
    const { closeDb, resetDbForTests } = await import("../queries/connection");
    const l = createSharedLimiter("down_test", 1, 60_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await closeDb();
    try {
      expect(await l.hit("x", 1_000)).toBe(0);
      expect(await l.hit("x", 1_000)).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await resetDbForTests();
    }
  });
});
