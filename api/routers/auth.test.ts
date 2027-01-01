import { describe, it, expect, beforeAll, vi } from "vitest";

import { t } from "@contracts/i18n";

process.env.DATABASE_URL = ":memory:";

/** Raw SQL on the test database (Postgres, "?" placeholders). */
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** How Jira answers: ok, 401 (bad / revoked credentials), 500, or unreachable. */
let jira: "ok" | "401" | "500" | "down" = "ok";

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (jira === "down") throw new TypeError("fetch failed");
    if (jira === "401") return json({ errorMessages: ["Unauthorized"] }, 401);
    if (jira === "500") return json({ errorMessages: ["boom"] }, 500);
    if (url.endsWith("/myself")) return json({ accountId: "acc-1", displayName: "Mario", avatarUrls: {} });
    if (url.includes("/search")) return json({ isLast: true, issues: [], total: 0 });
    return json({ errorMessages: [`unmocked ${url}`] }, 500);
  }),
);

/** Run once, after the next password that checks out and before the sign-in goes on. */
const afterCheck = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
vi.mock("../lib/password", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/password")>();
  return {
    ...real,
    verifyPassword: async (...args: Parameters<typeof real.verifyPassword>) => {
      const ok = await real.verifyPassword(...args);
      const run = afterCheck.run;
      afterCheck.run = null;
      if (ok) await run?.();
      return ok;
    },
  };
});

type Router = typeof import("../router").appRouter;
type Ctx = import("../context").TrpcContext;

describe("auth: sessions, cookies, login hardening", () => {
  let appRouter: Router;
  let app: typeof import("../boot").default;
  let ip = 0;

  /** A request from its own client address (each test's sign-ins don't share a rate limit by accident). */
  const anon = (url = "http://localhost/api/trpc", headers: Record<string, string> = {}): Ctx => ({
    req: new Request(url, { headers }),
    resHeaders: new Headers(),
    user: null,
    sessionId: null,
    remoteAddress: `192.0.2.${++ip % 250}`,
  });

  const PASSWORD = "a long enough password";

  /** A local account with a password (as after an invite). */
  const account = async (username: string, extra: Record<string, unknown> = {}) => {
    const { hashPassword } = await import("../lib/password");
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const [u] = await getDb()
      .insert(users)
      .values({ username, displayName: username, passwordHash: await hashPassword(PASSWORD), ...extra })
      .returning();
    return u;
  };

  const login = async (ctx = anon(), input: { username?: string; password?: string } = {}) => {
    await appRouter.createCaller(ctx).auth.login({ username: "mario", password: PASSWORD, ...input });
    return ctx.resHeaders.get("set-cookie") ?? "";
  };

  /** The signed-in context a cookie gives (as the HTTP layer builds it). */
  const fromCookie = async (setCookie: string, url = "http://localhost/api/trpc"): Promise<Ctx> => {
    const cookie = setCookie.split(";")[0];
    const { userFromRequest } = await import("../context");
    const req = new Request(url, { headers: { cookie } });
    const { user, sessionId } = await userFromRequest(req);
    return { req, resHeaders: new Headers(), user, sessionId };
  };

  const session = async (input: { username?: string } = {}) => fromCookie(await login(anon(), input));

  const sessionCount = async () => ((await q("SELECT count(*) AS n FROM sessions"))[0] as { n: number }).n;

  beforeAll(async () => {
    const conn = await import("../queries/connection");
    await conn.resetDbForTests();
    ({ appRouter } = await import("../router"));
    app = (await import("../boot")).default;
    await account("mario", { role: "admin" });
  });

  it("signs in with username (any case) and password, and refuses anything else with one message", async () => {
    expect(await login(anon(), { username: "Mario" })).toMatch(/ikl_session=/);
    for (const input of [{ password: "wrong password!" }, { username: "nobody" }]) {
      await expect(login(anon(), input)).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Wrong username or password." });
    }
  });

  it("says the roles held on the whole server: the one given, others added, or none", async () => {
    const u = await account("rolly");
    const roles = async () => (await appRouter.createCaller(await session({ username: "rolly" })).auth.me())?.roles;
    expect(await roles()).toEqual([]);
    const made = async (key: string) => ((await q("INSERT INTO roles (key, name, permissions, system, created_at) VALUES (?, ?, '[]', 0, 1) RETURNING id", key, `The ${key}`))[0] as { id: number }).id;
    const [analyst, helper, lead] = [await made("analyst"), await made("helper"), await made("squad-lead")];
    await q("UPDATE users SET role_id = ? WHERE id = ?", analyst, u.id);
    await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, NULL)", u.id, helper);
    // Held within a team only: not a role of the whole server.
    const [team] = await q("INSERT INTO teams (name, created_at) VALUES ('Squad', 1) RETURNING id");
    await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, ?)", u.id, lead, team.id);
    expect(await roles()).toEqual([
      { key: "analyst", name: "The analyst", system: false },
      { key: "helper", name: "The helper", system: false },
    ]);
  });

  it("an account without a password (not activated yet) can't sign in with one", async () => {
    await account("legacy", { passwordHash: null });
    await expect(login(anon(), { username: "legacy" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("two servers on one host get separate session cookies (port in the name)", async () => {
    const { userFromRequest } = await import("../context");
    const dev = (await login(anon("http://localhost:3000/api/trpc"))).split(";")[0];
    const prod = (await login(anon("http://localhost:47823/api/trpc"))).split(";")[0];
    expect(dev).toMatch(/^ikl_session_3000=/);
    expect(prod).toMatch(/^ikl_session_47823=/);
    // Default port (Tailscale https): the plain name, as before.
    expect(await login(anon("https://mac.tail1.ts.net/api/trpc"))).toMatch(/^ikl_session=/);
    // A browser sends both cookies to either port: each server picks its own.
    const both = { cookie: `${dev}; ${prod}` };
    const onDev = await userFromRequest(new Request("http://localhost:3000/api/trpc", { headers: both }));
    const onProd = await userFromRequest(new Request("http://localhost:47823/api/trpc", { headers: both }));
    expect(onDev.user).not.toBeNull();
    expect(onProd.user).not.toBeNull();
    expect(onDev.sessionId).not.toBe(onProd.sessionId);
  });

  it("a server on its own port takes only its own cookie (another port's app could set the plain one); logout clears only its own", async () => {
    const { userFromRequest } = await import("../context");
    const plain = (await login(anon("https://mac.tail1.ts.net/api/trpc"))).split(";")[0];
    expect((await userFromRequest(new Request("http://localhost:47823/api/trpc", { headers: { cookie: plain } }))).user).toBeNull();
    const own = (await login(anon("http://localhost:47823/api/trpc"))).split(";")[0];
    const req = new Request("http://localhost:47823/api/trpc", { headers: { cookie: `${plain}; ${own}` } });
    const { user, sessionId } = await userFromRequest(req);
    expect(user).not.toBeNull();
    const ctx = { ...anon("http://localhost:47823/api/trpc"), user, sessionId };
    await appRouter.createCaller(ctx).auth.logout();
    const cleared = ctx.resHeaders.get("set-cookie") ?? "";
    expect(cleared).toMatch(/ikl_session_47823=deleted/);
    // The plain name is the default port's server: signing out here leaves it signed in.
    expect(cleared).not.toMatch(/ikl_session=deleted/);
  });

  it("COOKIE_SECURE=1 forces Secure behind a proxy that hides the scheme", async () => {
    process.env.COOKIE_SECURE = "1";
    try {
      expect(await login(anon("http://127.0.0.1:47823/api/trpc"))).toMatch(/Secure/);
    } finally {
      delete process.env.COOKIE_SECURE;
    }
  });

  it("sets Secure only when the request came over HTTPS", async () => {
    expect(await login(anon("http://127.0.0.1:47823/api/trpc"))).not.toMatch(/Secure/);
    expect(await login(anon("https://ikl.example.it/api/trpc"))).toMatch(/Secure/);
    expect(await login(anon("http://127.0.0.1/api/trpc", { "x-forwarded-proto": "https" }))).toMatch(/Secure/);
    // The desktop app's LAN proxy ends TLS and copies the bytes on: the browser is on https.
    expect(await login(anon("http://127.0.0.1:47823/api/trpc", { host: "my-mac.local:47843" }))).toMatch(/Secure/);
  });

  it("rate limits sign-in attempts per account and per client address", async () => {
    await account("target");
    const from = (address: string) => ({ ...anon("http://localhost/api/trpc", { "x-forwarded-for": "203.0.113.9" }), remoteAddress: address });
    for (let i = 0; i < 10; i++) await expect(login(from(`198.51.100.${i}`), { username: "target", password: "wrong password!" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // The form says how long to wait.
    await expect(login(from("198.51.100.99"), { username: "target" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: expect.stringMatching(/^Too many sign-in attempts\. Try again in \d+ seconds?\.$/) });
    // The socket address counts; a spoofed X-Forwarded-For does not.
    for (let i = 0; i < 30; i++) await login(from("198.51.100.200"), { username: "nobody" }).catch(() => null);
    await expect(login(from("198.51.100.200"))).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await expect(login(from("198.51.100.201"))).resolves.toBeTruthy();
  });

  it("a blocked client address is refused before the account counts: it can't lock someone else out", async () => {
    await account("victim");
    const from = (address: string) => ({ ...anon(), remoteAddress: address });
    // The address spends its own budget on many names, one try each.
    for (let i = 0; i < 30; i++) await login(from("198.51.100.150"), { username: `name${i}`, password: "wrong password!" }).catch(() => null);
    // Blocked now: its tries on the victim are refused before they count against the victim.
    for (let i = 0; i < 15; i++) await expect(login(from("198.51.100.150"), { username: "victim", password: "wrong password!" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await expect(login(from("198.51.100.151"), { username: "victim" })).resolves.toMatch(/ikl_session=/);
  });

  it("logout works without a session and always clears the cookie", async () => {
    const ctx = anon();
    expect(await appRouter.createCaller(ctx).auth.logout()).toEqual({ ok: true });
    expect(ctx.resHeaders.get("set-cookie")).toMatch(/Max-Age=0/);
    // an expired session is still removed
    const s = await session();
    await q("UPDATE sessions SET expires_at = 0 WHERE id = ?", s.sessionId);
    const before = await sessionCount();
    await appRouter.createCaller({ ...s, user: null }).auth.logout();
    expect(await sessionCount()).toBe(before - 1);
  });

  describe("a new server", () => {
    it("in production, without INKLEDGER_ADMIN_PASSWORD, the first admin gets a random password in a private file, not \"admin\"", async () => {
      const { mkdtempSync, readFileSync, statSync, existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const accounts = await import("../queries/accounts");
      const file = path.join(mkdtempSync(path.join(tmpdir(), "ikl-admin-")), "initial-admin-password");
      await q("DELETE FROM users WHERE username = 'admin'");
      await q("UPDATE users SET role = 'member'");
      process.env.INITIAL_ADMIN_PASSWORD_PATH = file;
      try {
        expect(await accounts.ensureAdmin({ production: true, password: null })).toBe(true);
        const password = readFileSync(file, "utf8").trim();
        expect(password.length).toBeGreaterThanOrEqual(20);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        await expect(login(anon(), { username: "admin", password: "admin" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        const s = await fromCookie(await login(anon(), { username: "admin", password }));
        expect(await appRouter.createCaller(s).auth.me()).toMatchObject({ mustChangePassword: true });
        await appRouter.createCaller(s).auth.changePassword({ current: password, next: "the admin's own password" });
        // Used: the file goes with the password it held.
        expect(existsSync(file)).toBe(false);
      } finally {
        delete process.env.INITIAL_ADMIN_PASSWORD_PATH;
        await q("DELETE FROM users WHERE username = 'admin'");
        await q("UPDATE users SET role = 'admin' WHERE username = 'mario'");
      }
    });

    it("a new server starts with the AI off, an existing switch is never touched", async () => {
      const { ensureAdmin } = await import("../queries/accounts");
      const stored = async () => (await q<{ value: string }>("SELECT value FROM server_settings WHERE key = 'ai.enabled'")).map((r) => r.value);
      await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
      await q("UPDATE users SET role = 'member'");
      try {
        expect(await ensureAdmin({ password: "x-first-pass" })).toBe(true);
        expect(await stored()).toEqual(["false"]);
        // An admin turned it on, then the admin account went: a new one leaves the choice alone.
        await q("UPDATE server_settings SET value = 'true' WHERE key = 'ai.enabled'");
        await q("DELETE FROM users WHERE username = 'admin'");
        expect(await ensureAdmin({ password: "x-first-pass" })).toBe(true);
        expect(await stored()).toEqual(["true"]);
      } finally {
        await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
        await q("DELETE FROM users WHERE username = 'admin'");
        await q("UPDATE users SET role = 'admin' WHERE username = 'mario'");
      }
    });

    it("starts with one admin whose default password opens only the change of password", async () => {
      const { ensureAdmin, defaultAdminPending } = await import("../queries/accounts");
      await q("UPDATE users SET role = 'member'");
      expect(await ensureAdmin()).toBe(true);
      expect(await ensureAdmin()).toBe(false);
      expect(await defaultAdminPending()).toBe(true);
      const s = await fromCookie(await login(anon(), { username: "admin", password: "admin" }));
      expect(await appRouter.createCaller(s).auth.me()).toMatchObject({ username: "admin", role: "admin", mustChangePassword: true });
      await expect(appRouter.createCaller(s).issues.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "PASSWORD_CHANGE_REQUIRED" });
      await expect(appRouter.createCaller(s).auth.changePassword({ current: "admin", next: "short" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      // A wrong current password is said in the form: never UNAUTHORIZED, which signs the app out.
      await expect(appRouter.createCaller(s).auth.changePassword({ current: "not the password", next: "the admin's own password" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "Wrong username or password." });
      await expect(appRouter.createCaller(s).auth.changePassword({ current: "admin", next: "admin" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const changed = await appRouter.createCaller(s).auth.changePassword({ current: "admin", next: "the admin's own password" });
      expect(changed.mustChangePassword).toBe(false);
      expect(await defaultAdminPending()).toBe(false);
      const { userFromRequest } = await import("../context");
      // The session the password changed in ends too (a copy of its cookie stops working): this device gets a new one.
      expect((await userFromRequest(s.req)).user, "the old session ends").toBeNull();
      const renewed = await fromCookie(s.resHeaders.get("set-cookie") ?? "");
      expect(renewed.user, "a new session for this device").toMatchObject({ username: "admin" });
      await q("UPDATE users SET role = 'admin' WHERE username = 'mario'");
    });
  });

  describe("a sign-in and a password change at once", () => {
    const held = async (userId: number) =>
      (await q("SELECT (SELECT count(*) FROM sessions WHERE user_id = ?)::int AS sessions, (SELECT count(*) FROM remembered_devices WHERE user_id = ?)::int AS devices", userId, userId))[0];

    it("a plain sign-in makes one session and one remembered device", async () => {
      const u = await account("steady");
      await login(anon(), { username: "steady" });
      expect(await held(u.id)).toEqual({ sessions: 1, devices: 1 });
    });

    it("a password changed while the old one is being checked leaves no session of that sign-in, and answers 401", async () => {
      const u = await account("changing");
      const own = await session({ username: "changing" });
      let left: unknown;
      afterCheck.run = async () => {
        await appRouter.createCaller(own).auth.changePassword({ current: PASSWORD, next: "another long password" });
        left = await held(u.id);
      };
      const late = anon();
      await expect(appRouter.createCaller(late).auth.login({ username: "changing", password: PASSWORD })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: t("server.auth.changedMeanwhile") });
      expect(late.resHeaders.get("set-cookie")).toBeNull();
      expect(left).toBeDefined();
      expect(await held(u.id)).toEqual(left);
      expect(await login(anon(), { username: "changing", password: "another long password" })).toMatch(/ikl_session=/);
    });
  });

  describe("invites and account management", () => {
    it("a link a manager made no longer opens an account that now manages accounts; an owner's does", async () => {
      await account("keeper3", { permissions: '["manageUsers"]' });
      const k = appRouter.createCaller(await session({ username: "keeper3" }));
      const owner = appRouter.createCaller(await session());
      const token = (link: string) => link.split("/invite/")[1];
      const made = await k.users.invite({ username: "deputy", displayName: "Deputy", role: "member", permissions: [] });
      await owner.users.setAccess({ id: made.user.id, role: "member", permissions: ["manageUsers"] });
      const old = { token: token(made.link) };
      await expect(appRouter.createCaller(anon()).auth.invite(old)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ ...old, password: PASSWORD })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await q("SELECT password_hash FROM users WHERE id = ?", made.user.id)).toEqual([{ password_hash: null }]);
      const again = await owner.users.reinvite({ id: made.user.id });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token: token(again.link), password: PASSWORD })).resolves.toMatchObject({ username: "deputy" });
    });

    const admin = () => session();

    it("an admin invites someone with permissions; the link sets their password once and signs them in", async () => {
      const a = await admin();
      const { link, user } = await appRouter.createCaller(a).users.invite({ username: "Giulia", displayName: "Giulia", role: "member", permissions: ["manageStore"] });
      // What she may do: manageStore gets modules too (acquireModules), and runs what she holds (useModules).
      expect(user).toMatchObject({ username: "giulia", role: "member", permissions: ["manageStore", "acquireModules", "useModules"], pending: true });
      const token = link.split("/").pop()!;
      expect(await appRouter.createCaller(anon()).auth.invite({ token })).toEqual({ username: "giulia", displayName: "Giulia" });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token, password: "short" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const signedIn = anon();
      expect(await appRouter.createCaller(signedIn).auth.acceptInvite({ token, password: "giulia's password" })).toMatchObject({ username: "giulia" });
      expect(signedIn.resHeaders.get("set-cookie")).toMatch(/ikl_session=/);
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token, password: "another password" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await login(anon(), { username: "giulia", password: "giulia's password" })).toMatch(/ikl_session=/);
    });

    it("an admin sees how many trackers each account has, never which (T6)", async () => {
      const a = await admin();
      const [mine] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('counted', 'Counted', 1) RETURNING id");
      for (const host of ["https://c1.example", "https://c2.example"]) {
        await q("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, 'x', '{}', 'x', 1)", mine.id, host);
      }
      const listed = (await appRouter.createCaller(a).users.list()).find((u) => u.username === "counted")!;
      expect(listed.connections).toBe(2);
      expect(JSON.stringify(listed)).not.toContain("c1.example");
    });

    it("permissions are checked on the server: a member can't manage accounts", async () => {
      await account("member1");
      const m = await session({ username: "member1" });
      await expect(appRouter.createCaller(m).users.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(appRouter.createCaller(m).users.invite({ username: "x1", displayName: "X", role: "admin", permissions: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
      // Server-wide powers, each behind its permission.
      for (const call of [() => appRouter.createCaller(m).backup.get(), () => appRouter.createCaller(m).store.pending(), () => appRouter.createCaller(m).info.setAccess({ customHosts: [] })]) {
        await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      // Granted one, it has that one only.
      await q("UPDATE users SET permissions = '[\"runBackups\"]' WHERE username = 'member1'");
      const granted = await session({ username: "member1" });
      await expect(appRouter.createCaller(granted).backup.get()).resolves.toBeTruthy();
      await expect(appRouter.createCaller(granted).store.pending()).rejects.toMatchObject({ code: "FORBIDDEN" });
      // Restoring brings the backup's accounts back with it: owners only.
      await expect(appRouter.createCaller(granted).backup.restore({ name: "inkledger-20200101-000000.dump" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("a reset gives a temporary password, signs the account out everywhere, and forces a change", async () => {
      const target = await account("resetme");
      const before = await session({ username: "resetme" });
      const { password } = await appRouter.createCaller(await admin()).users.resetPassword({ id: target.id });
      const { userFromRequest } = await import("../context");
      expect((await userFromRequest(before.req)).user, "old session ended").toBeNull();
      const s = await fromCookie(await login(anon(), { username: "resetme", password }));
      await expect(appRouter.createCaller(s).issues.list()).rejects.toMatchObject({ message: "PASSWORD_CHANGE_REQUIRED" });
    });

    it("an admin renames an account: the new username signs in, the old one doesn't, its sessions stay", async () => {
      const a = await admin();
      const target = await account("renameme");
      const before = await session({ username: "renameme" });
      const renamed = await appRouter.createCaller(a).users.rename({ id: target.id, displayName: "  Renamed One ", username: " Renamed.One " });
      expect(renamed).toMatchObject({ id: target.id, displayName: "Renamed One", username: "renamed.one" });
      const { userFromRequest } = await import("../context");
      expect((await userFromRequest(before.req)).user?.id, "session kept").toBe(target.id);
      expect(await login(anon(), { username: "renamed.one", password: PASSWORD })).toMatch(/ikl_session=/);
      await expect(login(anon(), { username: "renameme", password: PASSWORD })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      // The name alone, its own username kept (any case): not "taken".
      await expect(appRouter.createCaller(a).users.rename({ id: target.id, displayName: "Only Name", username: "Renamed.One" })).resolves.toMatchObject({ displayName: "Only Name", username: "renamed.one" });
    });

    it("a rename is refused for a taken or invalid username, an empty name, or oneself", async () => {
      const a = await admin();
      const target = await account("renamee");
      await account("holder");
      const c = appRouter.createCaller(a);
      await expect(c.users.rename({ id: target.id, displayName: "X", username: "HOLDER" })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(c.users.rename({ id: target.id, displayName: "X", username: "no spaces" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(c.users.rename({ id: target.id, displayName: "   ", username: "renamee" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(c.users.rename({ id: a.user!.id, displayName: "X", username: "admin2" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const [still] = await q<{ username: string; display_name: string }>("SELECT username, display_name FROM users WHERE id = ?", target.id);
      expect(still).toEqual({ username: "renamee", display_name: "renamee" });
      // Without managing accounts, nobody else's.
      await account("plainmember");
      const m = appRouter.createCaller(await session({ username: "plainmember" }));
      await expect(m.users.rename({ id: target.id, displayName: "X", username: "x6" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("anyone renames themself, within the same rules", async () => {
      const me = await account("selfie");
      await account("other1");
      const c = appRouter.createCaller(await session({ username: "selfie" }));
      await expect(c.auth.rename({ displayName: "Self", username: "other1" })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(c.auth.rename({ displayName: "Self Ie", username: "Self.Ie" })).resolves.toMatchObject({ id: me.id, displayName: "Self Ie", username: "self.ie" });
      expect(await login(anon(), { username: "self.ie", password: PASSWORD })).toMatch(/ikl_session=/);
      // A reset password opens nothing but its change: no rename before it.
      await q("UPDATE users SET must_change_password = 1 WHERE id = ?", me.id);
      const forced = appRouter.createCaller(await session({ username: "self.ie" }));
      await expect(forced.auth.rename({ displayName: "Y", username: "self.ie" })).rejects.toMatchObject({ message: "PASSWORD_CHANGE_REQUIRED" });
    });

    it("an account manager who isn't an admin hands out no more than it holds, and can't take over a bigger account", async () => {
      await account("keeper", { permissions: '["manageUsers","useModules"]' });
      const k = appRouter.createCaller(await session({ username: "keeper" }));
      const boss = await account("boss", { role: "admin" });
      const ops = await account("ops", { permissions: '["manageServer"]' });
      const plain = await account("plain", { permissions: '["useModules"]' });
      const [pend] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('pend', 'Pend', 1) RETURNING id");
      const forbidden = { code: "FORBIDDEN" };
      // No admin, no power it lacks, for a new account or an existing one.
      await expect(k.users.invite({ username: "x2", displayName: "X", role: "admin", permissions: [] })).rejects.toMatchObject(forbidden);
      await expect(k.users.invite({ username: "x3", displayName: "X", role: "member", permissions: ["manageServer"] })).rejects.toMatchObject(forbidden);
      await expect(k.users.setAccess({ id: plain.id, role: "admin", permissions: [] })).rejects.toMatchObject(forbidden);
      await expect(k.users.setAccess({ id: plain.id, role: "member", permissions: ["runBackups"] })).rejects.toMatchObject(forbidden);
      // Nor sight of everyone's time.
      await expect(k.users.setAccess({ id: plain.id, role: "member", permissions: ["viewTeamTime"] })).rejects.toMatchObject(forbidden);
      // An admin, or an account with a power it lacks: no password reset, no new link, no change, no turning off.
      for (const id of [boss.id, ops.id]) {
        await expect(k.users.resetPassword({ id })).rejects.toMatchObject(forbidden);
        await expect(k.users.reinvite({ id })).rejects.toMatchObject(forbidden);
        await expect(k.users.setAccess({ id, role: "member", permissions: [] })).rejects.toMatchObject(forbidden);
        await expect(k.users.setDisabled({ id, disabled: true })).rejects.toMatchObject(forbidden);
        await expect(k.users.rename({ id, displayName: "Taken", username: `taken${id}` })).rejects.toMatchObject(forbidden);
      }
      const [still] = await q<{ password_hash: string; role: string; disabled_at: unknown }>("SELECT password_hash, role, disabled_at FROM users WHERE id = ?", boss.id);
      expect(still).toMatchObject({ password_hash: boss.passwordHash, role: "admin", disabled_at: null });
      // Within what it holds, it still manages.
      await expect(k.users.invite({ username: "x4", displayName: "X", role: "member", permissions: ["useModules"] })).resolves.toBeTruthy();
      await expect(k.users.resetPassword({ id: plain.id })).resolves.toBeTruthy();
      // Nor another account manager: once made, it would be beyond it (an admin's to manage).
      await expect(k.users.setAccess({ id: plain.id, role: "member", permissions: ["manageUsers"] })).rejects.toMatchObject(forbidden);
      await expect(k.users.invite({ username: "x7", displayName: "X", role: "member", permissions: ["manageUsers"] })).rejects.toMatchObject(forbidden);
      await q("UPDATE users SET permissions = '[\"manageUsers\"]' WHERE id = ?", plain.id);
      // A peer that manages accounts too is an admin's to change: else either could take the other over.
      await expect(k.users.resetPassword({ id: plain.id })).rejects.toMatchObject(forbidden);
      await expect(k.users.setDisabled({ id: plain.id, disabled: true })).rejects.toMatchObject(forbidden);
      await expect(k.users.setAccess({ id: plain.id, role: "member", permissions: [] })).rejects.toMatchObject(forbidden);
      await expect(k.users.reinvite({ id: pend.id })).resolves.toBeTruthy();
      // Modules too: only the ones it runs itself, given or held.
      await expect(k.users.invite({ username: "x5", displayName: "X", role: "member", permissions: ["useModules"], modules: ["kanbunny"] })).rejects.toMatchObject(forbidden);
      const gardener = await account("gardener", { permissions: '["useModules"]' });
      await q("UPDATE users SET module_grants = '[\"bonsai\"]' WHERE id = ?", gardener.id);
      await expect(k.users.setAccess({ id: gardener.id, role: "member", permissions: [] })).rejects.toMatchObject(forbidden);
      await q("UPDATE users SET module_grants = '[\"kanbunny\"]' WHERE username = 'keeper'");
      await expect(k.users.invite({ username: "x6", displayName: "X", role: "member", permissions: ["useModules"], modules: ["kanbunny"] })).resolves.toMatchObject({
        user: { modules: ["kanbunny"] },
      });
    });

    it("a password reset also revokes the account's share links", async () => {
      const a = appRouter.createCaller(await admin());
      const held = await account("held");
      await q("INSERT INTO settings (user_id, share_link_generation) VALUES (?, 2)", held.id);
      await a.users.resetPassword({ id: held.id });
      expect(await q("SELECT share_link_generation AS g FROM settings WHERE user_id = ?", held.id)).toEqual([{ g: 3 }]);
    });

    it("a new account runs no module unless it is given, one by one", async () => {
      const a = appRouter.createCaller(await admin());
      const plain = await a.users.invite({ username: "nomods", displayName: "No mods", role: "member", permissions: [] });
      expect(plain.user).toMatchObject({ permissions: [], modules: [] });
      const some = await a.users.setAccess({ id: plain.user.id, role: "member", permissions: ["useModules"], modules: ["kanbunny", "kanbunny", "Bad Id"].slice(0, 2) });
      expect(some).toMatchObject({ permissions: ["useModules"], modules: ["kanbunny"] });
      await expect(a.users.setAccess({ id: plain.user.id, role: "member", permissions: [], modules: ["Bad Id"] })).rejects.toThrow();
    });

    it("a link a manager made stops working once the account outgrows the manager, or has a password", async () => {
      await account("keeper2", { permissions: '["manageUsers","useModules"]' });
      const k = appRouter.createCaller(await session({ username: "keeper2" }));
      const a = appRouter.createCaller(await admin());
      const token = (link: string) => link.split("/invite/")[1];
      // Promoted after the link was made: the manager's link can't open an admin.
      const promoted = await k.users.invite({ username: "newbie", displayName: "Newbie", role: "member", permissions: [] });
      await a.users.setAccess({ id: promoted.user.id, role: "admin", permissions: [] });
      await expect(appRouter.createCaller(anon()).auth.invite({ token: token(promoted.link) })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token: token(promoted.link), password: "the manager's choice" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      // Given a password meanwhile (a reset): no link sets another one.
      const reset = await a.users.invite({ username: "resetlater", displayName: "R", role: "member", permissions: [] });
      await a.users.resetPassword({ id: reset.user.id });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token: token(reset.link), password: "someone else's" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      // A maker turned off (or no longer managing accounts): its links stop too.
      const kept = await k.users.invite({ username: "kept", displayName: "Kept", role: "member", permissions: [] });
      await q("UPDATE users SET disabled_at = ? WHERE username = 'keeper2'", Date.now());
      await expect(appRouter.createCaller(anon()).auth.invite({ token: token(kept.link) })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await q("UPDATE users SET disabled_at = NULL, permissions = '[\"useModules\"]' WHERE username = 'keeper2'");
      await expect(appRouter.createCaller(anon()).auth.invite({ token: token(kept.link) })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await q("UPDATE users SET permissions = '[\"manageUsers\",\"useModules\"]' WHERE username = 'keeper2'");
      // Within the manager's reach, its link still works.
      const fine = await k.users.invite({ username: "fine", displayName: "Fine", role: "member", permissions: ["useModules"] });
      await expect(appRouter.createCaller(anon()).auth.acceptInvite({ token: token(fine.link), password: "fine's own password" })).resolves.toMatchObject({ username: "fine" });
    });

    it("a new invite link is only for an account that hasn't set its password: an active one can't be taken over by one", async () => {
      const active = await account("settled");
      await expect(appRouter.createCaller(await admin()).users.reinvite({ id: active.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("a turned-off account can't sign in or use its sessions; the last admin can't be removed", async () => {
      const target = await account("leaving");
      const s = await session({ username: "leaving" });
      const a = await admin();
      await appRouter.createCaller(a).users.setDisabled({ id: target.id, disabled: true });
      const { userFromRequest } = await import("../context");
      expect((await userFromRequest(s.req)).user).toBeNull();
      await expect(login(anon(), { username: "leaving" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(appRouter.createCaller(a).users.setDisabled({ id: a.user!.id, disabled: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await q("UPDATE users SET role = 'member' WHERE username <> 'mario'");
      const other = await account("admin2", { role: "admin" });
      await appRouter.createCaller(a).users.setAccess({ id: other.id, role: "member", permissions: [] });
      const solo = await account("solo-admin", { role: "admin" });
      await q("UPDATE users SET role = 'member' WHERE username = 'mario'");
      const soloSession = await session({ username: "solo-admin" });
      await expect(appRouter.createCaller(soloSession).users.setAccess({ id: solo.id, role: "member", permissions: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await q("UPDATE users SET role = 'admin' WHERE username = 'mario'");
    });
  });

  describe("an account from before local accounts", () => {
    it("activates itself with its Jira login, picks a username and password, then signs in with those", async () => {
      // An account from a Jira login, before local accounts: no password, its Jira connection (a secret no key opens any more).
      const [old] = await q<{ id: number }>("INSERT INTO users (email, display_name, created_at) VALUES ('m@x.it', 'Mario', ?) RETURNING id", Date.now());
      await q(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, legacy, status, created_at) VALUES (?, 'jira', ?, 'acc-1', '{}', 'x', 1, 'unreadable', ?)",
        old.id,
        SITE,
        Date.now(),
      );
      const activate = (input: Record<string, string> = {}) =>
        appRouter.createCaller(anon()).auth.activate({ siteUrl: SITE, deployment: "cloud", authType: "basic", username: "m@x.it", secret: "t", newUsername: "mrossi", newPassword: "mario's new password", ...input });
      await expect(activate({ newUsername: "Bad Name!" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await activate()).toMatchObject({ username: "mrossi", id: old.id });
      await expect(activate({ newUsername: "again" })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await login(anon(), { username: "mrossi", password: "mario's new password" })).toMatch(/ikl_session=/);
      // Its Jira connection is the one it had, working again with the login just confirmed (sealed for it).
      expect(await q("SELECT count(*)::int AS n FROM connections c JOIN users u ON u.id = c.user_id WHERE u.username = 'mrossi'")).toEqual([{ n: 1 }]);
      const [conn] = await q<{ id: number; status: string; encrypted_secret: string }>("SELECT id, status, encrypted_secret FROM connections WHERE user_id = ?", old.id);
      expect(conn.status).toBe("ok");
      const { openSecret } = await import("../lib/crypto");
      expect(openSecret(conn.encrypted_secret, conn.id).plain).toBe("t");
    });

    it("two accounts activating with the same new username at once: one gets it, the other is told it is taken", async () => {
      const sites = ["https://twin-a.atlassian.net", "https://twin-b.atlassian.net"];
      for (const site of sites) {
        const [old] = await q<{ id: number }>("INSERT INTO users (email, display_name, created_at) VALUES ('t@x.it', 'Twin', ?) RETURNING id", Date.now());
        await q("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, legacy, status, created_at) VALUES (?, 'jira', ?, 'acc-1', '{}', 'x', 1, 'unreadable', ?)", old.id, site, Date.now());
      }
      const both = await Promise.allSettled(
        sites.map((siteUrl) => appRouter.createCaller(anon()).auth.activate({ siteUrl, deployment: "cloud", authType: "basic", username: "t@x.it", secret: "t", newUsername: "samename", newPassword: "a fine password" })),
      );
      expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
    });

    it("one account activated twice at once: the first one's username and password stay", async () => {
      const site = "https://twice.atlassian.net";
      const [old] = await q<{ id: number }>("INSERT INTO users (email, display_name, created_at) VALUES ('w@x.it', 'Twice', ?) RETURNING id", Date.now());
      await q("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, legacy, status, created_at) VALUES (?, 'jira', ?, 'acc-1', '{}', 'x', 1, 'unreadable', ?)", old.id, site, Date.now());
      const both = await Promise.allSettled(
        ["twice-a", "twice-b"].map((newUsername) => appRouter.createCaller(anon()).auth.activate({ siteUrl: site, deployment: "cloud", authType: "basic", username: "w@x.it", secret: "t", newUsername, newPassword: "a fine password" })),
      );
      const won = both.filter((r) => r.status === "fulfilled");
      expect(won).toHaveLength(1);
      expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
      const [row] = await q<{ username: string }>("SELECT username FROM users WHERE id = ?", old.id);
      expect(won[0]).toMatchObject({ value: { username: row.username } });
    });

    it("a site no account waits to activate on is never contacted: no Jira call, the same answer", async () => {
      const calls = vi.mocked(fetch).mock.calls.length;
      await expect(
        appRouter.createCaller(anon()).auth.activate({ siteUrl: "https://10.0.0.5:8080", deployment: "server", authType: "basic", username: "x", secret: "t", newUsername: "probe", newPassword: "a fine password" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(vi.mocked(fetch).mock.calls.length, "no request to the site").toBe(calls);
    });

    it("a Jira login with no account behind it gets nothing; Jira out of reach is said", async () => {
      // A site an account from before local accounts waits on (its Jira says who logs in).
      const [waiting] = await q<{ id: number }>("INSERT INTO users (email, display_name, created_at) VALUES ('w@x.it', 'Waiting', ?) RETURNING id", Date.now());
      await q(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, legacy, status, created_at) VALUES (?, 'jira', 'https://other.atlassian.net', 'acc-other', '{}', 'x', 1, 'unreadable', ?)",
        waiting.id,
        Date.now(),
      );
      const activate = (input: Record<string, string> = {}) =>
        appRouter.createCaller(anon()).auth.activate({ siteUrl: "https://other.atlassian.net", deployment: "cloud", authType: "basic", username: "x@x.it", secret: "t", newUsername: "newbie", newPassword: "a fine password", ...input });
      // Jira says the login is acc-1: not the account waiting there.
      await expect(activate()).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (const mode of ["down", "500"] as const) {
        jira = mode;
        // Only sites an account is connected to are asked: saying Jira is out of reach probes nothing.
        await expect(activate()).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Jira can't be reached right now: try again later. This doesn't count as a failed sign-in." });
      }
      jira = "401";
      await expect(activate({ deployment: "server" })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: expect.stringMatching(/username and password/) });
      await expect(activate()).rejects.toMatchObject({ message: expect.stringMatching(/email and API token/) });
      jira = "ok";
    });
  });

  it("connecting Jira: the site URL is normalized, and one Jira account belongs to one inkledger account", async () => {
    await account("conn1");
    await account("conn2");
    const one = await session({ username: "conn1" });
    const two = await session({ username: "conn2" });
    const site = "https://ACME2.atlassian.net:443/?x=1#top";
    const connected = await appRouter.createCaller(one).connections.addJira({ siteUrl: site, deployment: "cloud", authType: "basic", username: "c@x.it", secret: "t" });
    expect(connected.host).toBe("acme2.atlassian.net");
    await expect(appRouter.createCaller(two).connections.addJira({ siteUrl: "https://acme2.atlassian.net///", deployment: "cloud", authType: "basic", username: "c@x.it", secret: "t" })).rejects.toMatchObject({ code: "CONFLICT" });
    const { normalizeSiteUrl } = await import("./auth");
    expect(normalizeSiteUrl("http://Jira.Example.it:80/jira/")).toBe("http://jira.example.it/jira");
    expect(normalizeSiteUrl("https://jira.example.it:8443/")).toBe("https://jira.example.it:8443");
  });

  it("a revoked Jira token keeps the user signed in and sets the connection aside to reconnect", async () => {
    await account("jirauser");
    const s = await session({ username: "jirauser" });
    const added = await appRouter.createCaller(s).connections.addJira({ siteUrl: "https://revoked.atlassian.net", deployment: "cloud", authType: "basic", username: "r@x.it", secret: "t" });
    const { userFromRequest } = await import("../context");
    const fresh = { ...(await userFromRequest(s.req)), req: s.req, resHeaders: new Headers() };
    const before = await sessionCount();
    jira = "401";
    try {
      await expect(appRouter.createCaller(fresh).issues.sync()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringMatching(/reconnect/) });
    } finally {
      jira = "ok";
    }
    expect(await sessionCount()).toBe(before);
    expect(fresh.resHeaders.get("set-cookie")).toBeNull();
    expect(await appRouter.createCaller(fresh).connections.list()).toMatchObject([{ status: "auth_failed" }]);
    // Reconnected with working credentials: back to normal.
    await appRouter.createCaller(fresh).connections.reconnectJira({ id: added.id, siteUrl: "https://revoked.atlassian.net", deployment: "cloud", authType: "basic", username: "r@x.it", secret: "new" });
    expect(await appRouter.createCaller(fresh).connections.list()).toMatchObject([{ status: "ok" }]);
  });

  it("an undecryptable stored secret keeps the session; the connection is marked unreadable", async () => {
    await account("garbled");
    const s = await session({ username: "garbled" });
    await appRouter.createCaller(s).connections.addJira({ siteUrl: "https://garbled.atlassian.net", deployment: "cloud", authType: "basic", username: "g@x.it", secret: "t" });
    await q("UPDATE connections SET encrypted_secret = 'garbage' WHERE user_id = ?", s.user!.id);
    const { userFromRequest } = await import("../context");
    const ctx = { ...(await userFromRequest(s.req)), req: s.req, resHeaders: new Headers() };
    expect(await appRouter.createCaller(ctx).auth.me()).toMatchObject({ username: "garbled" });
    await expect(appRouter.createCaller(ctx).issues.sync()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await appRouter.createCaller(ctx).connections.list()).toMatchObject([{ status: "unreadable" }]);
    expect((await userFromRequest(s.req)).user).not.toBeNull();
  });

  describe("remembered device", () => {
    /** The cookies a login (or resume) set, as the browser would send them back. */
    const cookiesOf = (setCookie: string) =>
      setCookie
        .split(/,(?=\s*ikl_)/)
        .map((c) => c.trim().split(";")[0])
        .filter((c) => !c.endsWith("=deleted"))
        .join("; ");
    const rememberOf = (set: string) => cookiesOf(set).split("; ").find((c) => c.startsWith("ikl_remember="))!;

    it("signs in again without the password after a sign-out, asking no tracker", async () => {
      const set = await login();
      expect(set).toMatch(/ikl_remember=/);
      const remember = rememberOf(set);
      const back = anon("http://localhost/api/trpc", { cookie: remember });
      expect(await appRouter.createCaller(back).auth.remembered()).toMatchObject({ displayName: "mario", username: "mario" });
      const before = await sessionCount();
      jira = "down";
      try {
        expect((await appRouter.createCaller(back).auth.resume()).username).toBe("mario");
      } finally {
        jira = "ok";
      }
      expect(await sessionCount()).toBe(before + 1);
      // The token rotates: the old one no longer works.
      expect(back.resHeaders.get("set-cookie")).toMatch(/ikl_remember=/);
      await expect(appRouter.createCaller(anon("http://localhost/api/trpc", { cookie: remember })).auth.resume()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("one remembered token resumes once: two requests with it at the same time leave one session and one token", async () => {
      await account("twin");
      const remember = rememberOf(await login(anon(), { username: "twin" }));
      const [{ id }] = await q<{ id: number }>("SELECT id FROM users WHERE username = 'twin'");
      const sessionsBefore = (await q<{ n: number }>("SELECT count(*)::int AS n FROM sessions WHERE user_id = ?", id))[0].n;
      const ctxs = [0, 1].map(() => anon("http://localhost/api/trpc", { cookie: remember }));
      const both = await Promise.allSettled(ctxs.map((c) => appRouter.createCaller(c).auth.resume()));
      expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "UNAUTHORIZED" } });
      // The one that lost never deletes the device's cookie (the winner just set its new token).
      const loser = ctxs[both.findIndex((r) => r.status === "rejected")];
      expect(loser.resHeaders.get("set-cookie") ?? "").not.toMatch(/ikl_remember=deleted/);
      expect(await q("SELECT count(*)::int AS n FROM remembered_devices WHERE user_id = ?", id)).toEqual([{ n: 1 }]);
      expect(await q("SELECT count(*)::int AS n FROM sessions WHERE user_id = ?", id)).toEqual([{ n: sessionsBefore + 1 }]);
    });

    it("another port's device cookie is not this server's", async () => {
      const remember = rememberOf(await login());
      const other = anon("http://localhost:3000/api/trpc", { cookie: remember, host: "localhost:3000" });
      expect(await appRouter.createCaller(other).auth.remembered()).toBeNull();
    });

    it("a password change forgets the account's other devices", async () => {
      await account("changer");
      const remember = rememberOf(await login(anon(), { username: "changer" }));
      const s = await session({ username: "changer" });
      await appRouter.createCaller(s).auth.changePassword({ current: PASSWORD, next: "a different long password" });
      expect(await appRouter.createCaller(anon("http://localhost/api/trpc", { cookie: remember })).auth.remembered()).toBeNull();
    });

    it("forget drops it for good", async () => {
      const remember = rememberOf(await login());
      await appRouter.createCaller(anon("http://localhost/api/trpc", { cookie: remember })).auth.forget();
      expect(await appRouter.createCaller(anon("http://localhost/api/trpc", { cookie: remember })).auth.remembered()).toBeNull();
    });
  });

  it("a session in use is extended past half its life; a fresh one is left alone", async () => {
    const cookie = (await login()).split(";")[0];
    const { createContext } = await import("../context");
    const ctxFor = () => {
      const req = new Request("http://localhost/api/trpc", { headers: { cookie } });
      return { req, resHeaders: new Headers(), info: {} } as unknown as Parameters<typeof createContext>[0];
    };
    const fresh = ctxFor();
    const s = await createContext(fresh);
    expect(fresh.resHeaders.get("set-cookie")).toBeNull();
    await q("UPDATE sessions SET expires_at = ? WHERE id = ?", Date.now() + 3600_000, s.sessionId);
    const old = ctxFor();
    await createContext(old);
    expect(old.resHeaders.get("set-cookie")).toMatch(/ikl_session=/);
    const [row] = await q<{ expires_at: number }>("SELECT expires_at FROM sessions WHERE id = ?", s.sessionId);
    expect(row.expires_at).toBeGreaterThan(Date.now() + 20 * 24 * 3600_000);
  });

  it("a JSON body over 1 MB answers 413", async () => {
    const send = (size: number) => app.request("/api/trpc/auth.logout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: "a".repeat(size) }) });
    const big = await send(1024 * 1024);
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "Payload Too Large" });
    expect((await send(1024)).status).toBe(200);
  });

  it("refuses unparseable or opaque origins on state-changing requests", async () => {
    for (const origin of ["null", "not a url"]) {
      const res = await app.request("/api/trpc/auth.logout", {
        method: "POST",
        headers: { origin, host: "localhost", "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status, origin).toBe(403);
    }
    const ok = await app.request("http://localhost/api/trpc/auth.logout", {
      method: "POST",
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: "{}",
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });
});
