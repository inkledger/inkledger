// Queries to sign a user out everywhere, by how many sessions it has (docs/dev/measuring.md).
// Counted from the call to its return; the result is checked too: every session and
// remembered device of the user ends, the kept one stays, nobody else's goes.
import { beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

import { countQueries } from "../testing/countQueries";

const q: typeof import("./connection").q = async (text, ...params) => (await import("./connection")).q(text, ...params);

/**
 * Queries by sessions S (one of them kept). Before Wave 2: 2 / 6 / 21 (one delete per session).
 * Since a resume can't outlive it: one more, the account's row locked first (still flat in S).
 */
const MEASURED = { 1: 3, 5: 3, 20: 3 } as const;

describe("signOutEverywhere", () => {
  let me = 0;
  let other = 0;

  beforeAll(async () => {
    await (await import("./connection")).resetDbForTests();
    [{ id: me }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('so', 'So', 1) RETURNING id");
    [{ id: other }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('so2', 'So2', 1) RETURNING id");
  });

  for (const s of [1, 5, 20] as const) {
    it(`${s} sessions, one kept`, async () => {
      await q("DELETE FROM sessions");
      await q("DELETE FROM remembered_devices");
      for (let i = 0; i < s; i++) await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", `s${i}`, me, Date.now() + 86_400_000);
      await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('theirs', ?, ?, 1)", other, Date.now() + 86_400_000);
      await q("INSERT INTO remembered_devices (id, user_id, expires_at, last_used_at, created_at) VALUES ('d-me', ?, ?, 1, 1), ('d-theirs', ?, ?, 1, 1)", me, Date.now() + 86_400_000, other, Date.now() + 86_400_000);
      const { signOutEverywhere } = await import("./accounts");
      const counter = countQueries();
      try {
        await signOutEverywhere(me, "s0");
        console.info(`[measure] signOutEverywhere, ${s} sessions: ${counter.n}`);
        expect(counter.n).toBeLessThanOrEqual(MEASURED[s]);
      } finally {
        counter.stop();
      }
      expect(await q("SELECT id FROM sessions ORDER BY id")).toEqual([{ id: "s0" }, { id: "theirs" }]);
      expect(await q("SELECT id FROM remembered_devices")).toEqual([{ id: "d-theirs" }]);
    });
  }

  it("no session kept, and a user with none: the same, nobody else's touched", async () => {
    await q("DELETE FROM sessions");
    for (let i = 0; i < 3; i++) await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", `s${i}`, me, Date.now() + 86_400_000);
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('theirs', ?, ?, 1)", other, Date.now() + 86_400_000);
    const { signOutEverywhere } = await import("./accounts");
    await signOutEverywhere(me);
    expect(await q("SELECT id FROM sessions")).toEqual([{ id: "theirs" }]);
    await signOutEverywhere(me, "s0");
    expect(await q("SELECT id FROM sessions")).toEqual([{ id: "theirs" }]);
  });
});

describe("purgeExpiredAccess", () => {
  it("drops expired remembered devices and invite links, keeps the live ones", async () => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('pa', 'Pa', 1) RETURNING id");
    await q("DELETE FROM remembered_devices");
    const now = Date.now();
    await q("INSERT INTO remembered_devices (id, user_id, expires_at, last_used_at, created_at) VALUES ('d-old', ?, ?, 1, 1), ('d-live', ?, ?, 1, 1)", id, now - 1, id, now + 86_400_000);
    await q("INSERT INTO invites (id, user_id, expires_at, created_at) VALUES ('i-old', ?, ?, 1), ('i-live', ?, ?, 1)", id, now - 1, id, now + 86_400_000);
    const { purgeExpiredAccess } = await import("./accounts");
    expect(await purgeExpiredAccess(now)).toEqual({ devices: 1, invites: 1, scimTokens: 0 });
    expect(await q("SELECT id FROM remembered_devices")).toEqual([{ id: "d-live" }]);
    expect(await q("SELECT id FROM invites")).toEqual([{ id: "i-live" }]);
  });

  it("ends the SCIM tokens of whoever was turned off or erased before that ended them, nobody else's", async () => {
    const [on, off] = await q<{ id: number }>("INSERT INTO users (username, display_name, disabled_at, created_at) VALUES ('tk-on', 'On', NULL, 1), ('tk-off', 'Off', 5, 1) RETURNING id");
    const [{ id: idp }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, created_at) VALUES ('oidc', 'Corp', 1) RETURNING id");
    await q("INSERT INTO scim_tokens (provider_id, token_hash, created_by, created_at, revoked_at) VALUES (?, 'tk-on', ?, 1, NULL), (?, 'tk-off', ?, 1, NULL), (?, 'tk-gone', NULL, 1, NULL), (?, 'tk-old', ?, 1, 7)", idp, on.id, idp, off.id, idp, idp, off.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { purgeExpiredAccess } = await import("./accounts");
    expect((await purgeExpiredAccess()).scimTokens).toBe(2);
    warn.mockRestore();
    expect(await q("SELECT token_hash FROM scim_tokens WHERE revoked_at IS NULL")).toEqual([{ token_hash: "tk-on" }]);
    expect(await q("SELECT revoked_at FROM scim_tokens WHERE token_hash = 'tk-old'")).toEqual([{ revoked_at: 7 }]);
  });
});

describe("withAccessAll", () => {
  it("reads every account's access in the same few queries at any count, as withAccess reads each", async () => {
    const roleIds = (await q<{ id: number }>("SELECT id FROM roles ORDER BY id")).map((r) => r.id);
    expect(roleIds.length).toBeGreaterThan(0);
    const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('wa', 1) RETURNING id");
    for (let i = 0; i < 50; i++) {
      const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role_id, created_at) VALUES (?, 'Wa', ?, 1) RETURNING id", `wa${i}`, i % 3 === 0 ? roleIds[i % roleIds.length] : null);
      if (i % 2 === 0) await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, NULL)", id, roleIds[(i + 1) % roleIds.length]);
      if (i % 5 === 0) await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, ?)", id, roleIds[0], team);
    }
    const { getDb } = await import("./connection");
    const { users } = await import("@db/schema");
    const { asc } = await import("drizzle-orm");
    const { withAccess, withAccessAll } = await import("./accounts");
    const list = await getDb().select().from(users).orderBy(asc(users.id));
    const counter = countQueries();
    let all: Awaited<ReturnType<typeof withAccessAll>>;
    try {
      all = await withAccessAll(list);
      expect(counter.n).toBeLessThanOrEqual(2);
    } finally {
      counter.stop();
    }
    const one = await Promise.all(list.map((u) => withAccess(u)));
    const sorted = (a: (typeof one)[number]) => ({ ...a, access: { ...a.access, extra: [...a.access.extra].sort((x, y) => x.id - y.id), teams: [...a.access.teams].sort((x, y) => x.role.id - y.role.id) } });
    expect(all.map(sorted)).toEqual(one.map(sorted));
  });
});
