// Access taken away while something else is under way, on a real Postgres with a connection each (PGlite
// has one: no proof of locks): someone taken out of a team that reads a repository while a manager who
// doesn't read it saves the same person, a password changed while the old one signs in, a team deleted
// while it gets a lead. What was taken away stays so, whichever of the two is first. Each case holds a row from a connection of its own, starts the
// writes one after the other, lets go once each waits (Postgres says so: log_lock_waits, sent to the
// client) or is done, and reads who is left.
//   pnpm test:db && pnpm exec tsx api/routers/memberRace.ts
// Only the test database (inkledger-test-db, 127.0.0.1:54331): it makes a database of its own there and
// drops it.
import pg from "pg";

const ADMIN = new URL("postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger");
const name = `ikl_member_race_${process.pid}`;
const target = new URL(ADMIN);
target.pathname = `/${name}`;
Object.assign(process.env, { DATABASE_URL: target.toString(), NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off" });

const admin = new pg.Client({ connectionString: ADMIN.toString() });
await admin.connect();
await admin.query(`CREATE DATABASE "${name}"`);
// A wait is told to the client that waits, at once.
for (const set of ["log_lock_waits = on", "client_min_messages = 'log'", "deadlock_timeout = '20ms'"]) await admin.query(`ALTER DATABASE "${name}" SET ${set}`);

const { closeDb, getDb, initDb, q } = await import("../queries/connection");
const { users } = await import("@db/schema");
const { hashPassword } = await import("../lib/password");
const { appRouter } = await import("../router");
const { patchGroup, scimGroupById } = await import("../scim/resources");
const { providerById } = await import("../sso/store");

const problems: string[] = [];
const same = (what: string, got: unknown, wanted: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) problems.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
};

/** The next time a connection of the server's pool says it waits for a lock. */
let onWait: () => void = () => undefined;
function listen(): void {
  const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
  // The database is dropped at the end: a connection still closing then is told so.
  pool.on("error", () => undefined);
  const heard = new WeakSet<object>();
  pool.on("acquire", (client) => {
    if (heard.has(client)) return;
    heard.add(client);
    client.on("notice", (n) => {
      if (/still waiting for/.test(n.message ?? "")) onWait();
    });
  });
}

/** `writes` started in order while `held` is done and not committed, each once the one before waits or is over; then committed. */
async function during(held: [text: string, ...params: unknown[]], ...writes: (() => Promise<unknown>)[]): Promise<string[]> {
  const gate = new pg.Client({ connectionString: target.toString() });
  await gate.connect();
  try {
    await gate.query("BEGIN");
    await gate.query(held[0], held.slice(1));
    const running: Promise<string>[] = [];
    for (const write of writes) {
      const waits = new Promise<void>((resolve) => (onWait = resolve));
      const run = write().then(
        () => "done",
        (e: Error & { code?: string; status?: number }) => String(e.status ?? e.code ?? e.message),
      );
      running.push(run);
      await Promise.race([waits, run]);
    }
    await gate.query("COMMIT");
    return await Promise.all(running);
  } finally {
    await gate.end();
  }
}

async function prove(): Promise<void> {
  await initDb();
  listen();
  let n = 0;
  const account = async (o: Partial<typeof users.$inferInsert> = {}) => (await getDb().insert(users).values({ username: `u${++n}`, displayName: `U${n}`, passwordHash: "x", ...o }).returning())[0];
  const as = (user: Awaited<ReturnType<typeof account>>) => appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
  const boss = as(await account({ role: "admin" }));
  const teams = as(await account({ permissions: '["manageTeams"]' }));
  const people = as(await account({ permissions: '["manageUsers"]' }));
  const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, external_id, created_at) VALUES ('Readers', 'readers', 1) RETURNING id");
  const [{ id: repo }] = await q<{ id: number }>("INSERT INTO ai_repositories (name, url, host, sealed_private_key, public_key, key_fingerprint, readers_url, deny_globs, created_at, updated_at) VALUES ('Shop', 'ssh://x', '10.0.0.7', '', 'k', 'f', 'ssh://x', '[]', 1, 1) RETURNING id");
  await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", repo, team);
  // A provider whose token was made by someone who may not give the repository.
  const [{ id: idp }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, created_at) VALUES ('oidc', 'Corp', 1) RETURNING id");
  const [{ id: tokenId }] = await q<{ id: number }>("INSERT INTO scim_tokens (provider_id, token_hash, created_by, created_at) VALUES (?, 'x', ?, 1) RETURNING id", idp, (await account({ permissions: '["manageAuth"]' })).id);
  const provider = await providerById(idp);
  if (!provider) throw new Error("no provider");
  const actor = { provider, tokenId };

  const member = async () => {
    const p = await account({ authSource: "scim", scimManaged: 1 });
    await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, ?, 1)", idp, p.id, p.username);
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, p.id);
    return p.id;
  };
  const isIn = async (id: number) => (await q("SELECT 1 FROM team_members WHERE user_id = ?", id)).length > 0;
  const saves: Record<string, (id: number) => Promise<unknown>> = {
    "teams.setMember": (userId) => teams.teams.setMember({ teamId: team, userId, role: "member" }),
    "users.setAccess": (id) => people.users.setAccess({ id, permissions: [], modules: [], teams: [{ teamId: team, lead: false }] }),
    "a SCIM group": async (id) => patchGroup(actor, await scimGroupById(actor, String(team)), [{ op: "add", path: "members", value: [{ value: String(id) }] }]),
  };
  for (const [what, save] of Object.entries(saves)) {
    // Taken out first, not yet committed: the save waits, then would be giving the team anew.
    const out = await member();
    const said = await during(["DELETE FROM team_members WHERE team_id = $1 AND user_id = $2", team, out], () => save(out));
    same(`${what} after the removal`, [said, await isIn(out)], [[what === "a SCIM group" ? "403" : "FORBIDDEN"], false]);
    // Nothing going on: saved as they are, they stay.
    const there = await member();
    same(`${what} alone`, [await save(there).then(() => "done", String), await isIn(there)], ["done", true]);
  }
  // The save first, stopped after it decided (the account's row is held): the removal that follows holds.
  const last = await member();
  const both = await during(["SELECT 1 FROM users WHERE id = $1 FOR UPDATE", last], () => saves["users.setAccess"](last), () => boss.teams.removeMember({ teamId: team, userId: last }));
  same("the removal after users.setAccess", [both, await isIn(last)], [["done", "done"], false]);

  // The old password checked, then its sign-in waits for the change: it opens nothing.
  const visitor = () => appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: null, sessionId: null });
  const old = "the old password";
  const passwordHash = await hashPassword(old);
  const sessionsOf = async (id: number) => (await q("SELECT 1 FROM sessions WHERE user_id = ?", id)).length;
  const signIn = (username: string | null) => () => visitor().auth.login({ username: username ?? "", password: old });
  const changed = await account({ passwordHash });
  const late = await during(["UPDATE users SET password_hash = 'another' WHERE id = $1", changed.id], signIn(changed.username));
  same("a sign-in after the password changed", [late, await sessionsOf(changed.id)], [["UNAUTHORIZED"], 0]);
  // The sign-in first, the reset waiting behind it: the session it opened ends with the others.
  const reset = await account({ passwordHash });
  const two = await during(["SELECT 1 FROM users WHERE id = $1 FOR UPDATE", reset.id], signIn(reset.username), () => boss.users.resetPassword({ id: reset.id }));
  same("a reset behind a sign-in", [two[1], await sessionsOf(reset.id)], ["done", 0]);
  const calm = await account({ passwordHash });
  same("a sign-in alone", [await signIn(calm.username)().then(() => "done", String), await sessionsOf(calm.id)], ["done", 1]);

  // An account being turned off: the SCIM token it asks for meanwhile isn't made.
  const leaving = await account({ role: "admin" });
  const asked = await during(["UPDATE users SET disabled_at = 7 WHERE id = $1", leaving.id], () => as(leaving).sso.createScimToken({ providerId: idp, label: "" }));
  same("a SCIM token asked for while its maker is turned off", [asked, (await q("SELECT 1 FROM scim_tokens WHERE created_by = ?", leaving.id)).length], [["FORBIDDEN"], 0]);
  const staying = await account({ role: "admin" });
  same("a SCIM token alone", [await as(staying).sso.createScimToken({ providerId: idp, label: "" }).then(() => "done", String), (await q("SELECT 1 FROM scim_tokens WHERE created_by = ?", staying.id)).length], ["done", 1]);

  // A lead being put in, not yet committed: whoever only manages teams waits, then may not delete it.
  const makeTeam = async (name: string) => (await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", name))[0].id;
  const isTeam = async (id: number) => (await q("SELECT 1 FROM teams WHERE id = ?", id)).length > 0;
  const soonLed = await makeTeam("Soon led");
  const gone = await during(["INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'lead')", soonLed, calm.id], () => teams.teams.remove({ id: soonLed }));
  same("a team deleted while it gets a lead", [gone, await isTeam(soonLed)], [["FORBIDDEN"], true]);
  const plain = await makeTeam("No lead");
  same("a team without a lead deleted", [await teams.teams.remove({ id: plain }).then(() => "done", String), await isTeam(plain)], ["done", false]);
}

try {
  await prove();
} catch (e) {
  problems.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  await closeDb();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
for (const p of problems) console.error("member-race: " + p);
console.log(problems.length ? "member-race: FAILED" : "member-race: ok");
process.exit(problems.length ? 1 : 0);
