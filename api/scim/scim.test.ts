import { describe, it, expect, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";

/**
 * SCIM 2.0 as Entra ID and Okta drive it (api/sso/simulators/scim.ts): provisioning, updates,
 * deactivation (sessions gone, never a hard delete, never the last owner), groups as teams,
 * and the bearer token (hashed, per provider; revoked: 401).
 */

process.env.DATABASE_URL = ":memory:";

const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);

let call: (path: string, init?: RequestInit) => Promise<Response>;
let sim: ReturnType<typeof import("../sso/simulators/scim").scimSimulator>;
let providerId: number;
const TOKEN = "ikl_scim_test-token-0123456789abcdef";

beforeAll(async () => {
  const { resetDbForTests } = await import("../queries/connection");
  await resetDbForTests();
  const { registerScimRoutes } = await import("./routes");
  const app = new Hono<{ Bindings: HttpBindings }>();
  registerScimRoutes(app);
  call = async (path, init) => app.request(path, init);
  const [{ id }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, created_at) VALUES ('oidc', 'Entra', 'https://login.example/t/v2.0', 1) RETURNING id");
  providerId = id;
  const { sha256Hex } = await import("../lib/hash");
  await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_at) VALUES (?, ?, 'Entra', 1)", providerId, sha256Hex(TOKEN));
  const { scimSimulator } = await import("../sso/simulators/scim");
  sim = scimSimulator(call, TOKEN);
});

describe("SCIM users", () => {
  it("Entra provisions once (looked up by userName, then created), linked by externalId, no password", async () => {
    const made = await sim.entra.provision({ userName: "ada@example.com", externalId: "oid-ada", displayName: "Ada", email: "ada@example.com" });
    expect(made.status).toBe(201);
    const again = await sim.entra.provision({ userName: "ADA@example.com", externalId: "oid-ada" });
    expect(again.status).toBe(200);
    expect(again.body?.id).toBe(made.body?.id);
    const [row] = await q<{ username: string; auth_source: string; scim_managed: number; password_hash: string | null }>("SELECT username, auth_source, scim_managed, password_hash FROM users WHERE id = ?", Number(made.body?.id));
    expect(row).toEqual({ username: "ada", auth_source: "scim", scim_managed: 1, password_hash: null });
    expect(await q("SELECT subject FROM user_identities WHERE user_id = ?", Number(made.body?.id))).toEqual([{ subject: "oid-ada" }]);
  });

  it("deactivation (Entra's string boolean) turns the account off and ends its sessions; DELETE never removes it", async () => {
    const made = await sim.okta.create({ userName: "bob@example.com", externalId: "oid-bob" });
    const id = Number(made.body?.id);
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('sess-bob', ?, ?, 1)", id, Date.now() + 3_600_000);
    expect((await sim.entra.setActive(String(id), false)).status).toBe(200);
    expect(await q("SELECT count(*)::int AS n FROM sessions WHERE user_id = ?", id)).toEqual([{ n: 0 }]);
    expect((await q<{ off: boolean }>("SELECT disabled_at IS NOT NULL AS off FROM users WHERE id = ?", id))[0].off).toBe(true);
    expect((await sim.entra.setActive(String(id), true)).body?.active).toBe(true);
    expect((await sim.remove(String(id))).status).toBe(204);
    expect(await q("SELECT count(*)::int AS n FROM users WHERE id = ? AND disabled_at IS NOT NULL", id)).toEqual([{ n: 1 }]);
  });

  it("the last owner can't be deactivated", async () => {
    const made = await sim.okta.create({ userName: "root@example.com" });
    const id = Number(made.body?.id);
    await q("UPDATE users SET disabled_at = 1 WHERE role = 'admin' AND id <> ?", id);
    await q("UPDATE users SET role = 'admin' WHERE id = ?", id);
    const out = await sim.okta.deactivate(String(id));
    expect(out.status).toBe(400);
    expect(out.body?.scimType).toBe("mutability");
    expect((await q<{ off: boolean }>("SELECT disabled_at IS NOT NULL AS off FROM users WHERE id = ?", id))[0].off).toBe(false);
  });

  it("accounts made any other way are invisible to SCIM (no takeover of a local account)", async () => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('local1', 'Local', 1) RETURNING id");
    expect((await sim.send("GET", `/Users/${id}`)).status).toBe(404);
    expect((await sim.okta.deactivate(String(id))).status).toBe(404);
  });

  it("an externalId already linked to another account of this provider is refused at once, naming externalId", async () => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, auth_source, created_at) VALUES ('pat', 'Pat', 'sso', 1) RETURNING id");
    await q("INSERT INTO user_identities (user_id, provider_id, subject, created_at) VALUES (?, ?, 'ext-1', 1)", id, providerId);
    const { getDb } = await import("../queries/connection");
    const transactions = vi.spyOn(getDb(), "transaction");
    try {
      const out = await sim.okta.create({ userName: "p@corp.example", externalId: "ext-1" });
      expect(out.status).toBe(409);
      expect(out.body).toMatchObject({ scimType: "uniqueness", detail: "externalId already linked" });
      expect(transactions.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      transactions.mockRestore();
    }
    expect(await q("SELECT count(*)::int AS n FROM users WHERE scim_user_name = 'p@corp.example'")).toEqual([{ n: 0 }]);
  });

  it("filters other than attribute eq value are refused", async () => {
    const out = await sim.send("GET", `/Users?filter=${encodeURIComponent('userName co "a"')}`);
    expect(out.status).toBe(400);
    expect(out.body?.scimType).toBe("invalidFilter");
  });
});

describe("SCIM user updates", () => {
  it("a changed externalId moves this provider's sign-in link with it; one linked elsewhere is refused", async () => {
    const made = await sim.okta.create({ userName: "eve@example.com", externalId: "nick-eve" });
    const id = String(made.body?.id);
    const patch = (value: string) => sim.send("PATCH", `/Users/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "externalId", value }] });
    expect((await patch("oid-eve")).status).toBe(200);
    expect(await q("SELECT subject FROM user_identities WHERE user_id = ? AND provider_id = ?", Number(id), providerId)).toEqual([{ subject: "oid-eve" }]);
    await sim.okta.create({ userName: "fay@example.com", externalId: "oid-fay" });
    const clash = await patch("oid-fay");
    expect(clash.status).toBe(409);
    expect(await q("SELECT external_id FROM users WHERE id = ?", Number(id))).toEqual([{ external_id: "oid-eve" }]);
  });

  it("an account signed in under another subject keeps its link when an externalId comes, equal to it or not", async () => {
    const patch = (id: string, value: string) => sim.send("PATCH", `/Users/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "externalId", value }] });
    for (const [name, subject] of [["hal", "sub-hal"], ["ivy", "oid-ivy"]] as const) {
      const made = await sim.okta.create({ userName: `${name}@example.com` });
      const id = String(made.body?.id);
      // Its first sign-in took the pending link over.
      await q("UPDATE user_identities SET subject = ? WHERE user_id = ? AND provider_id = ?", subject, Number(id), providerId);
      expect((await patch(id, `oid-${name}`)).status).toBe(200);
      expect(await q("SELECT subject FROM user_identities WHERE user_id = ? AND provider_id = ?", Number(id), providerId)).toEqual([{ subject }]);
      expect(await q("SELECT external_id FROM users WHERE id = ?", Number(id))).toEqual([{ external_id: `oid-${name}` }]);
    }
  });

  it("a full update that also turns off the last owner changes nothing", async () => {
    const made = await sim.okta.create({ userName: "solo@example.com", externalId: "oid-solo" });
    const id = Number(made.body?.id);
    await q("UPDATE users SET disabled_at = 1 WHERE role = 'admin' AND id <> ?", id);
    await q("UPDATE users SET role = 'admin', disabled_at = NULL WHERE id = ?", id);
    const out = await sim.okta.replace(String(id), { userName: "renamed@example.com", displayName: "Renamed", active: false });
    expect(out.status).toBe(400);
    expect(await q("SELECT scim_user_name, display_name, disabled_at IS NULL AS on FROM users WHERE id = ?", id)).toEqual([{ scim_user_name: "solo@example.com", display_name: "solo@example.com", on: true }]);
  });

  it("a token of one provider reaches only the accounts that provider provisioned", async () => {
    const made = await sim.okta.create({ userName: "gil@example.com", externalId: "oid-gil" });
    const id = String(made.body?.id);
    const [{ id: other }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, created_at) VALUES ('oidc', 'Pilot', 'https://pilot.example/v2.0', 1) RETURNING id");
    const { sha256Hex } = await import("../lib/hash");
    const OTHER = "ikl_scim_other-token-0123456789abcdef";
    await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_at) VALUES (?, ?, 'Pilot', 1)", other, sha256Hex(OTHER));
    const { scimSimulator } = await import("../sso/simulators/scim");
    const pilot = scimSimulator(call, OTHER);
    expect((await pilot.send("GET", `/Users/${id}`)).status).toBe(404);
    expect((await pilot.okta.deactivate(id)).status).toBe(404);
    expect((await pilot.remove(id)).status).toBe(404);
    const listed = await pilot.send("GET", `/Users?filter=${encodeURIComponent('userName eq "gil@example.com"')}`);
    expect(listed.body?.totalResults).toBe(0);
    expect(await q("SELECT disabled_at IS NULL AS on FROM users WHERE id = ?", Number(id))).toEqual([{ on: true }]);
    expect((await sim.send("GET", `/Users/${id}`)).status).toBe(200);
  });
});

describe("SCIM groups", () => {
  it("a group becomes a team; members follow Entra's add and remove", async () => {
    const g = await sim.entra.createGroup("Platform", "grp-platform");
    expect(g.status).toBe(201);
    const u = await sim.okta.create({ userName: "carol@example.com" });
    await sim.entra.addMember(String(g.body?.id), String(u.body?.id));
    expect(await q("SELECT role FROM team_members WHERE team_id = ? AND user_id = ?", Number(g.body?.id), Number(u.body?.id))).toEqual([{ role: "member" }]);
    await sim.entra.removeMember(String(g.body?.id), String(u.body?.id));
    expect(await q("SELECT count(*)::int AS n FROM team_members WHERE team_id = ?", Number(g.body?.id))).toEqual([{ n: 0 }]);
  });
});

describe("a group whose team reads a repository", () => {
  const permissions = (...p: string[]) => JSON.stringify(p);
  const maker = async (name: string, granted: string[]) => (await q<{ id: number }>("INSERT INTO users (username, display_name, permissions, created_at) VALUES (?, ?, ?, 1) RETURNING id", name, name, permissions(...granted)))[0].id;
  /** A provider with a token made by `createdBy`, and its simulator. */
  async function provided(name: string, createdBy: number | null) {
    const [{ id }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, created_at) VALUES ('oidc', ?, 'https://idp.example/v2.0', 1) RETURNING id", name);
    const secret = `ikl_scim_${name}-token-0123456789abcdef`;
    await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, ?, ?, ?, 1)", id, (await import("../lib/hash")).sha256Hex(secret), name, createdBy);
    return { id, sim: (await import("../sso/simulators/scim")).scimSimulator(call, secret) };
  }
  const members = async (teamId: number) => (await q<{ user_id: number }>("SELECT user_id FROM team_members WHERE team_id = ? ORDER BY user_id", teamId)).map((r) => r.user_id);
  const idOf = (r: { body: Record<string, unknown> | null }) => Number(r.body?.id);
  let repo: number;
  const open = (teamId: number) => q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", repo, teamId);
  beforeAll(async () => {
    [{ id: repo }] = await q<{ id: number }>("INSERT INTO ai_repositories (name, url, host, sealed_private_key, public_key, key_fingerprint, readers_url, deny_globs, created_at, updated_at) VALUES ('Shop', 'ssh://git@10.0.0.7:22/shop.git', '10.0.0.7', '', 'k', 'f', 'ssh://git@10.0.0.7:22/shop.git', '[]', 1, 1) RETURNING id");
  });

  it("takes nobody in by a token whose maker may not give it, whichever way they are added, nor half a change", async () => {
    const itAdmin = await maker("it-admin", ["manageAuth"]);
    const { sim: idp } = await provided("late", itAdmin);
    const was = idOf(await idp.okta.create({ userName: "was@example.com" }));
    const mole = idOf(await idp.okta.create({ userName: "mole@example.com" }));
    const group = idOf(await idp.entra.createGroup("Engineers", "late-eng"));
    expect((await idp.entra.addMember(String(group), String(was))).status).toBe(200);
    // Opened to code only now, after the token was made.
    await open(group);
    const value = [{ value: String(was) }, { value: String(mole) }];
    const patch = (op: object) => idp.send("PATCH", `/Groups/${group}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "displayName", value: "Renamed" }, op] });
    for (const out of [
      await patch({ op: "add", path: "members", value }),
      await patch({ op: "replace", path: "members", value }),
      await patch({ op: "add", value: { members: value } }),
      await patch({ op: "replace", value: { members: value } }),
      await idp.send("PUT", `/Groups/${group}`, { displayName: "Renamed", members: value }),
    ]) expect(out).toMatchObject({ status: 403, body: { detail: "This group reads repositories the account that made this token may not give: make a new token with one that manages the server or reads them" } });
    expect(await q("SELECT name FROM teams WHERE id = ?", group)).toEqual([{ name: "Engineers" }]);
    expect(await members(group)).toEqual([was]);
    // Who was there stays, and goes; a maker who reads it may.
    expect((await patch({ op: "replace", path: "members", value: [{ value: String(was) }] })).status).toBe(200);
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", group, itAdmin);
    expect((await idp.entra.addMember(String(group), String(mole))).status).toBe(200);
    await q("UPDATE users SET disabled_at = 1 WHERE id = ?", itAdmin);
    expect((await idp.entra.removeMember(String(group), String(mole))).status).toBe(200);
    expect((await idp.entra.addMember(String(group), String(mole))).status).toBe(403);
  });

  it("nor does the default access give it, nor an account that has it change hands or come back", async () => {
    const [itAdmin, boss] = [await maker("it-admin-2", ["manageAuth"]), await maker("boss", ["manageAuth", "manageServer"])];
    const [{ id: readers }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('Default readers', 1) RETURNING id");
    await open(readers);
    const { id, sim: idp } = await provided("defaults", itAdmin);
    await q("UPDATE identity_providers SET default_access = ? WHERE id = ?", JSON.stringify({ permissions: [], teamIds: [readers] }), id);
    expect((await idp.okta.create({ userName: "new@example.com" })).status).toBe(403);
    expect(await q("SELECT 1 FROM users WHERE scim_user_name = 'new@example.com'")).toEqual([]);
    const makes = (by: number) => q("UPDATE scim_tokens SET created_by = ? WHERE provider_id = ?", by, id);
    await makes(boss);
    const known = String(idOf(await idp.okta.create({ userName: "known@example.com" })));
    expect(await members(readers)).toEqual([Number(known)]);
    await makes(itAdmin);
    const externalId = (value: string) => idp.send("PATCH", `/Users/${known}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "externalId", value }] });
    expect((await externalId("somebody-else")).status).toBe(403);
    expect((await idp.okta.replace(known, { userName: "somebody@example.com" })).status).toBe(403);
    expect(await q("SELECT subject FROM user_identities WHERE user_id = ?", Number(known))).toEqual([{ subject: "scim-pending:known@example.com" }]);
    // Its name, and turning it off, open nothing; back on, it reads again.
    expect((await idp.entra.rename(known, "Known")).status).toBe(200);
    expect((await idp.entra.setActive(known, false)).status).toBe(200);
    expect((await idp.entra.setActive(known, true)).status).toBe(403);
    await makes(boss);
    expect((await idp.entra.setActive(known, true)).status).toBe(200);
    expect((await externalId("known-1")).status).toBe(200);
  });

  it("is reached, with its people, by the provider they are of", async () => {
    const boss = await maker("boss-2", ["manageAuth", "manageServer"]);
    const [{ sim: one }, { sim: two }] = [await provided("one", boss), await provided("two", boss)];
    const [ann, bea] = [idOf(await one.okta.create({ userName: "ann@example.com" })), idOf(await two.okta.create({ userName: "bea@example.com" }))];
    const group = idOf(await one.entra.createGroup("One's", "one-eng"));
    // Another provider's person isn't this one's to place.
    await one.entra.addMember(String(group), String(bea));
    await one.entra.addMember(String(group), String(ann));
    expect(await members(group)).toEqual([ann]);
    expect((await two.entra.addMember(String(group), String(bea))).status).toBe(404);
    expect((await two.send("GET", `/Groups/${group}`)).status).toBe(404);
    expect((await two.remove(String(group))).status).toBe(404);
    expect((await two.send("DELETE", `/Groups/${group}`)).status).toBe(404);
    expect((await two.send("GET", `/Groups?filter=${encodeURIComponent('externalId eq "one-eng"')}`)).body?.totalResults).toBe(0);
    expect((await one.send("GET", `/Groups?filter=${encodeURIComponent('externalId eq "one-eng"')}`)).body?.totalResults).toBe(1);
    expect(await members(group)).toEqual([ann]);
  });
});

describe("SCIM addresses", () => {
  it("meta.location and Location are absolute under PUBLIC_URL, the path alone while it is unset", async () => {
    const { scimUrl } = await import("./resources");
    expect(scimUrl("/Users/8", null)).toBe("/scim/v2/Users/8");
    expect(scimUrl("/Users/8", "https://time.example.com")).toBe("https://time.example.com/scim/v2/Users/8");
    expect(scimUrl("/Groups/3", "https://example.com/ikl/")).toBe("https://example.com/ikl/scim/v2/Groups/3");
    const { env } = await import("../lib/env");
    const was = env.publicUrl;
    try {
      env.publicUrl = null;
      const relative = await sim.okta.create({ userName: "rel@example.com" });
      expect((relative.body?.meta as { location?: string } | undefined)?.location).toBe(`/scim/v2/Users/${String(relative.body?.id)}`);
      env.publicUrl = "https://time.example.com";
      const res = await call("/scim/v2/Users", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/scim+json" }, body: JSON.stringify({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "abs@example.com" }) });
      expect(res.status).toBe(201);
      const made = (await res.json()) as { id: string; meta: { location: string } };
      expect(made.meta.location).toBe(`https://time.example.com/scim/v2/Users/${made.id}`);
      expect(res.headers.get("location")).toBe(made.meta.location);
      const group = (await (await call(`/scim/v2/Groups`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/scim+json" }, body: JSON.stringify({ displayName: "Absolute" }) })).json()) as { id: string; meta: { location: string } };
      expect(group.meta.location).toBe(`https://time.example.com/scim/v2/Groups/${group.id}`);
      const types = (await (await call("/scim/v2/ResourceTypes", { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { Resources: { meta: { location: string } }[] };
      expect(types.Resources.map((r) => r.meta.location)).toEqual(["https://time.example.com/scim/v2/ResourceTypes/User", "https://time.example.com/scim/v2/ResourceTypes/Group"]);
    } finally {
      env.publicUrl = was;
    }
  });
});

describe("SCIM tokens", () => {
  it("no token, a wrong one or a revoked one: 401; every write is audited as scim", async () => {
    expect((await call("/scim/v2/Users")).status).toBe(401);
    expect((await call("/scim/v2/Users", { headers: { authorization: "Bearer ikl_scim_wrong-token-000000000" } })).status).toBe(401);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE actor_kind = 'scim' AND action LIKE 'scim.%'"))[0].n).toBeGreaterThan(0);
    await q("UPDATE scim_tokens SET revoked_at = 1 WHERE provider_id = ?", providerId);
    expect((await sim.send("GET", "/Users")).status).toBe(401);
  });
});

describe("what a token may give is what its maker may", () => {
  const MAKER_SHORT = "gives more than the account that made this token may give: make a new token with an owner";
  let itAdmin: number;
  let owner: number;
  let provider: number;
  let idp: ReturnType<typeof import("../sso/simulators/scim").scimSimulator>;

  const maker = async (name: string, role: "it-admin" | "owner") =>
    (await q<{ id: number }>("INSERT INTO users (username, display_name, role, role_id, created_at) SELECT ?, ?, ?, id, 1 FROM roles WHERE key = ? RETURNING id", name, name, role === "owner" ? "admin" : "member", role))[0].id;
  /** From here on the provider's token is one this account made. */
  const madeBy = (id: number) => q("UPDATE scim_tokens SET created_by = ? WHERE provider_id = ?", id, provider);
  const made = async (userName: string, externalId: string) => {
    const out = await idp.okta.create({ userName, externalId });
    expect(out.status).toBe(201);
    return Number(out.body?.id);
  };
  const relink = (id: number, value: string) => idp.send("PATCH", `/Users/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "externalId", value }] });
  const subject = async (id: number) => (await q<{ subject: string }>("SELECT subject FROM user_identities WHERE user_id = ?", id))[0].subject;
  const off = async (id: number) => (await q<{ off: boolean }>("SELECT disabled_at IS NOT NULL AS off FROM users WHERE id = ?", id))[0].off;
  const refusal = { status: 403, body: { detail: expect.stringContaining(MAKER_SHORT) as unknown } };

  beforeAll(async () => {
    itAdmin = await maker("maker-it", "it-admin");
    owner = await maker("maker-owner", "owner");
    [{ id: provider }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, created_at) VALUES ('oidc', 'Given', 'https://idp.example/given', 1) RETURNING id");
    const secret = "ikl_scim_given-token-0123456789abcdef";
    await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, ?, 'given', ?, 1)", provider, (await import("../lib/hash")).sha256Hex(secret), itAdmin);
    idp = (await import("../sso/simulators/scim")).scimSimulator(call, secret);
  });

  it("an account holding the owner role: relinked or turned back on only by an owner's token, turned off by either", async () => {
    await madeBy(itAdmin);
    const id = await made("chief@example.com", "ext-chief");
    await q("UPDATE users SET role = 'admin', role_id = (SELECT id FROM roles WHERE key = 'owner') WHERE id = ?", id);
    expect(await relink(id, "ext-other")).toMatchObject(refusal);
    expect(await subject(id)).toBe("ext-chief");
    expect((await idp.entra.setActive(String(id), false)).status).toBe(200);
    expect(await off(id)).toBe(true);
    expect(await idp.entra.setActive(String(id), true)).toMatchObject(refusal);
    expect(await off(id)).toBe(true);

    await madeBy(owner);
    expect((await idp.entra.setActive(String(id), true)).status).toBe(200);
    expect(await off(id)).toBe(false);
    expect((await relink(id, "ext-other")).status).toBe(200);
    expect(await subject(id)).toBe("ext-other");
    expect((await idp.entra.setActive(String(id), false)).status).toBe(200);
    expect(await off(id)).toBe(true);
  });

  it("turning off the account that made the token answers, then the token opens nothing, whoever turns it on again", async () => {
    const id = await made("gone@example.com", "ext-gone");
    await madeBy(id);
    expect((await idp.entra.setActive(String(id), false)).body?.active).toBe(false);
    expect(await off(id)).toBe(true);
    expect((await idp.send("GET", "/Users")).status).toBe(401);
    // Said where whoever runs the server looks: the directory has stopped.
    await (await import("../lib/audit")).flushAudit();
    const [said] = await q<{ after: string }>("SELECT after FROM audit_events WHERE action = 'scim.deactivateUser' AND target_id = ?", String(id));
    expect(JSON.parse(said.after)).toMatchObject({ active: false, provisioningEnded: 1 });
    await (await import("../queries/connection")).getDb().transaction(async (tx) => (await import("../queries/accounts")).endAccountOf(tx, id));
    await q("UPDATE users SET disabled_at = NULL WHERE id = ?", id);
    expect((await idp.send("GET", "/Users")).status).toBe(401);
    // A token is never turned on again by the product: only this file's next tests need it.
    await q("UPDATE scim_tokens SET revoked_at = NULL WHERE provider_id = ?", provider);
  });

  it("an account without powers is relinked, turned off and back on with an IT admin's token", async () => {
    await madeBy(itAdmin);
    const id = await made("plain@example.com", "ext-plain");
    expect((await relink(id, "ext-plain-2")).status).toBe(200);
    expect(await subject(id)).toBe("ext-plain-2");
    expect((await idp.entra.setActive(String(id), false)).status).toBe(200);
    expect((await idp.entra.setActive(String(id), true)).status).toBe(200);
    expect(await off(id)).toBe(false);
  });

  it("a team with a lead takes members only by an owner's token", async () => {
    await madeBy(itAdmin);
    const id = await made("member@example.com", "ext-member");
    const group = Number((await idp.entra.createGroup("Led team", "grp-led")).body?.id);
    const [{ id: lead }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('team-leader', 'L', 1) RETURNING id");
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'lead')", group, lead);
    const members = () => q("SELECT user_id FROM team_members WHERE team_id = ? AND role = 'member'", group);
    expect(await idp.entra.addMember(String(group), String(id))).toMatchObject(refusal);
    expect(await members()).toEqual([]);
    await madeBy(owner);
    expect((await idp.entra.addMember(String(group), String(id))).status).toBe(200);
    expect(await members()).toEqual([{ user_id: id }]);
  });

  it("a default access that sees team time makes accounts only with an owner's token", async () => {
    await madeBy(itAdmin);
    await q("UPDATE identity_providers SET default_access = ? WHERE id = ?", JSON.stringify({ permissions: ["viewTeamTime"], teamIds: [] }), provider);
    const create = () => idp.okta.create({ userName: "viewer@example.com", externalId: "ext-viewer" });
    const rows = () => q("SELECT permissions FROM users WHERE scim_user_name = 'viewer@example.com'");
    expect(await create()).toMatchObject(refusal);
    expect(await rows()).toEqual([]);
    await madeBy(owner);
    expect((await create()).status).toBe(201);
    expect(await rows()).toEqual([{ permissions: JSON.stringify(["viewTeamTime"]) }]);
  });
});
