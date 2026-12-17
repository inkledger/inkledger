import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

/** A switch the test turns on to make the seed fail half way (after its first writes). */
const failSealing = vi.hoisted(() => ({ on: false }));
vi.mock("../lib/crypto", async (actual) => {
  const real = await actual<typeof import("../lib/crypto")>();
  return {
    ...real,
    sealSecret: (plain: string, id: number) => {
      if (failSealing.on) throw new Error("sealing failed");
      return real.sealSecret(plain, id);
    },
  };
});

const { q, resetDbForTests } = await import("../queries/connection");
const { ensureAdmin } = await import("../queries/accounts");
const { verifyPassword } = await import("../lib/password");
const { DEMO_ISSUES, DEMO_GITHUB_ISSUES, DEMO_USERNAME, demoSeedRefusal, seedDemo } = await import("./seed");

const NOW = new Date(2026, 11, 16, 16, 40).getTime(); // a Wednesday afternoon, local time
const rows = async (table: string) => Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))[0].n);

describe("demo seed", () => {
  beforeEach(async () => {
    failSealing.on = false;
    await resetDbForTests();
    await ensureAdmin({ password: "first" });
  });

  it("seeds a new server: one demo account that signs in, its trackers, issues, worklogs and timer", async () => {
    expect(await demoSeedRefusal()).toBeNull();
    const account = await seedDemo({ now: NOW, password: "demo-password" });
    expect(account).toEqual({ username: DEMO_USERNAME, password: "demo-password" });

    const [user] = await q<{ id: number; password_hash: string; must_change_password: number }>("SELECT id, password_hash, must_change_password FROM users WHERE username = ?", DEMO_USERNAME);
    expect(await verifyPassword("demo-password", user.password_hash)).toBe(true);
    expect(user.must_change_password).toBe(0);
    expect(await rows("issues")).toBe(DEMO_ISSUES.length + DEMO_GITHUB_ISSUES.length);
    expect(await rows("worklogs")).toBeGreaterThan(50);
    expect(await rows("timers")).toBe(1);
    // Both trackers look synced (the app starts no first sync) and their secrets are sealed for them.
    expect(await rows("connection_sync")).toBe(4);
    const secrets = await q<{ encrypted_secret: string }>("SELECT encrypted_secret FROM connections");
    expect(secrets.every((c) => c.encrypted_secret.length > 0 && !c.encrypted_secret.includes("demo"))).toBe(true);
  });

  it("writes nothing after its now, and the timer ran for the last 52 minutes", async () => {
    await seedDemo({ now: NOW });
    const [{ latest }] = await q<{ latest: string }>("SELECT max(started + time_spent_seconds * 1000) AS latest FROM worklogs");
    expect(Number(latest)).toBeLessThanOrEqual(NOW);
    const [timer] = await q<{ started_at: string; issue_key: string }>("SELECT started_at, issue_key FROM timers");
    expect(Number(timer.started_at)).toBe(NOW - 52 * 60_000);
    expect(timer.issue_key).toBe("WEB-512");
  });

  it("names only fictional hosts and addresses", async () => {
    await seedDemo({ now: NOW });
    const urls = [
      ...(await q<{ u: string }>("SELECT base_url AS u FROM connections")),
      ...(await q<{ u: string }>("SELECT url AS u FROM issues")),
    ].map((r) => new URL(r.u).hostname);
    expect(urls.every((host) => host.endsWith(".example"))).toBe(true);
    const [{ email }] = await q<{ email: string }>("SELECT email FROM users WHERE username = ?", DEMO_USERNAME);
    expect(email.endsWith(".example")).toBe(true);
  });

  it("refuses a server already in use, writing nothing", async () => {
    await q("INSERT INTO users (username, display_name, role, created_at) VALUES ('mario', 'Mario', 'member', 1)");
    expect(await demoSeedRefusal()).toMatch(/accounts in use/);
    await expect(seedDemo({ now: NOW })).rejects.toThrow(/not seeding the demo/);
    expect(await rows("issues")).toBe(0);
  });

  it("refuses once the admin has chosen its password (a server someone set up)", async () => {
    await q("UPDATE users SET must_change_password = 0");
    expect(await demoSeedRefusal()).toMatch(/accounts in use/);
  });

  it("refuses to run twice", async () => {
    await seedDemo({ now: NOW });
    await expect(seedDemo({ now: NOW })).rejects.toThrow(/accounts in use/);
    expect(await rows("timers")).toBe(1);
  });

  it("leaves nothing behind when it fails half way", async () => {
    failSealing.on = true;
    await expect(seedDemo({ now: NOW })).rejects.toThrow(/sealing failed/);
    expect(await rows("users")).toBe(1);
    expect(await rows("connections")).toBe(0);
    failSealing.on = false;
    expect(await demoSeedRefusal()).toBeNull();
  });
});
