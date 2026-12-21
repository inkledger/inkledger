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
    const own = async (table: string) => Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`, user.id))[0].n);
    expect(await own("issues")).toBe(DEMO_ISSUES.length + DEMO_GITHUB_ISSUES.length);
    expect(await own("worklogs")).toBeGreaterThan(50);
    expect(await rows("timers")).toBe(1);
    // Both trackers look synced (the app starts no first sync) and their secrets are sealed for them.
    expect(await rows("connection_sync")).toBe(4);
    const secrets = await q<{ encrypted_secret: string }>("SELECT encrypted_secret FROM connections");
    expect(secrets.every((c) => c.encrypted_secret.length > 0 && !c.encrypted_secret.includes("demo"))).toBe(true);
  });

  it("gives the demo a team at work: teammates on the same Jira, their time, chats, notes, ideas and issue work", async () => {
    await seedDemo({ now: NOW });
    const [team] = await q<{ name: string; members: string; leads: string }>("SELECT t.name, count(*) AS members, count(*) FILTER (WHERE m.role = 'lead') AS leads FROM teams t JOIN team_members m ON m.team_id = t.id GROUP BY t.name");
    expect({ ...team, members: Number(team.members), leads: Number(team.leads) }).toEqual({ name: "Field apps", members: 5, leads: 1 });
    // Each teammate holds the demo's Jira issues on a connection of their own to the same Jira.
    const held = await q<{ username: string; n: string; base: string }>("SELECT u.username, count(i.id) AS n, min(c.base_url) AS base FROM users u JOIN connections c ON c.user_id = u.id JOIN issues i ON i.connection_id = c.id WHERE u.username IN ('priya', 'marco', 'lena', 'tom') GROUP BY u.username");
    expect(held).toHaveLength(4);
    for (const h of held) expect({ n: Number(h.n), base: h.base }).toEqual({ n: DEMO_ISSUES.length, base: "https://jira.lumen-robotics.example" });
    // Their time stops before today: the demo account's day is the only one under way.
    const [{ last }] = await q<{ last: string }>("SELECT max(w.started + w.time_spent_seconds * 1000) AS last FROM worklogs w JOIN users u ON u.id = w.user_id WHERE u.username <> ?", DEMO_USERNAME);
    expect(Number(last)).toBeLessThan(new Date(2026, 11, 16).getTime());
    // Two chats, one with a message the demo account hasn't read.
    const chats = await q<{ issue_key: string; unread: string }>("SELECT t.issue_key, count(m.id) FILTER (WHERE m.id > cm.last_read_id) AS unread FROM chat_threads t JOIN chat_members cm ON cm.thread_id = t.id JOIN users u ON u.id = cm.user_id AND u.username = ? JOIN chat_messages m ON m.thread_id = t.id GROUP BY t.issue_key ORDER BY t.issue_key", DEMO_USERNAME);
    expect(chats.map((c) => [c.issue_key, Number(c.unread)])).toEqual([["APP-221", 0], ["WEB-512", 2]]);
    expect(await rows("markdown_notes")).toBeGreaterThanOrEqual(4);
    expect(await rows("ideas")).toBeGreaterThanOrEqual(4);
    const work = await q<{ kind: string; n: string }>("SELECT kind, count(*) AS n FROM issue_work GROUP BY kind ORDER BY kind");
    expect(work.map((w) => [w.kind, Number(w.n)])).toEqual([["assessment", 4], ["plan", 3], ["resolution", 1]]);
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
    const emails = await q<{ email: string }>("SELECT email FROM users WHERE email IS NOT NULL AND email <> ''");
    expect(emails.length).toBeGreaterThanOrEqual(5);
    expect(emails.every((e) => e.email.endsWith(".example"))).toBe(true);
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

  it("sets due dates by calendar days, also across the autumn clock change", async () => {
    await seedDemo({ now: new Date(2026, 9, 20, 10).getTime() });
    expect(await q("SELECT DISTINCT due_date FROM issues WHERE key = 'WEB-531'")).toEqual([{ due_date: "2026-11-01" }]);
  });
});
