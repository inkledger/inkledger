// Two administrators, or two nodes, at the same moment, on a real Postgres (docs/work/reference-code.md):
// what PGlite, one connection, can't show. Each pair starts from the same state: one wins and the other
// is told, readers chosen for an address never outlive it, a day's reading is one row and one event.
// Then access taken away, again and again and each way there is, while it is read: a check begun after it
// was taken away never passes, one while it is there always does, and no check adds up two moments.
//   pnpm test:db && pnpm exec tsx api/code/accessRace.ts [--rounds 25]
// Only the test database (inkledger-test-db, 127.0.0.1:54331): it makes a database of its own there and drops it.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

const TEST_DB = new URL("postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger");
const rounds = Number(process.argv[process.argv.indexOf("--rounds") + 1]) || 25;

const same = (what: string, got: unknown, wanted: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
};

async function prove(): Promise<void> {
  const { closeDb, initDb, q } = await import("../queries/connection");
  await initDb();
  const { setAccess } = await import("./access");
  const { setDeny } = await import("./deny");
  const { readingFor } = await import("./read");
  const { rulesIdOf, sourceKeyOf } = await import("./tools");
  const { ChangedMeanwhile, RepoGone } = await import("./repos/row");
  const store = await import("./repos/store");
  const { generateDeployKey } = await import("./repos/sshKey");
  const { parseSshAddress } = await import("./repos/sshAddress");
  const { verifyAudit } = await import("../lib/audit");

  /** Both at once: how many were written; any refusal but `refusal` is a failure of the proof. */
  const wins = async (refusal: new (...a: never[]) => Error, ...both: Promise<unknown>[]) => {
    const said = await Promise.allSettled(both);
    for (const s of said) if (s.status === "rejected" && !(s.reason instanceof refusal)) throw s.reason;
    return said.filter((s) => s.status === "fulfilled").length;
  };
  const [url1, url2] = ["ssh://git@192.0.2.7:22/acme/one.git", "ssh://git@192.0.2.7:22/acme/two.git"].map((u) => parseSshAddress(u));
  const [{ id: person }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('boss', 'Boss', 'admin', 1) RETURNING id");
  const teams = (await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('A', 1), ('B', 1) RETURNING id")).map((r) => r.id);
  await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", teams[0], person);
  const repo = (n: string) => store.createRepo({ name: n, address: url1, branch: "main", key: generateDeployKey("k"), createdBy: person });
  const readers = async (id: number) => (await q<{ team_id: number }>("SELECT team_id FROM code_repository_access WHERE repository_id = ? ORDER BY team_id", id)).map((r) => r.team_id);

  for (let i = 0; i < rounds; i++) {
    const r = await repo(`Readers ${i}`);
    const source = { url: r.url, sourceVersion: 1, branch: "main" };
    const seen = { ...source, roleIds: [], teamIds: [] };
    const open = (team: number) => setAccess(r.id, { seen, wanted: { roleIds: [], teamIds: [team] } });
    same("two choices of readers written", await wins(ChangedMeanwhile, open(teams[0]), open(teams[1])), 1);
    same("readers after two choices", (await readers(r.id)).length, 1);

    const moved = await repo(`Moved ${i}`);
    await wins(ChangedMeanwhile, setAccess(moved.id, { seen, wanted: { roleIds: [], teamIds: [teams[0]] } }), store.updateRepo(moved, { name: moved.name, address: url2, branch: "main" }));
    const after = await store.repoById(moved.id);
    same("a new address, with the readers of the one before", [after?.url, after?.readersUrl, after?.sourceVersion, await readers(moved.id)], [url2.url, null, 2, []]);

    const deny = (glob: string) => setDeny(r.id, { globs: [glob], seen: [], source, removing: [] });
    same("two changes of what is never read written", await wins(ChangedMeanwhile, deny("a/**"), deny("b/**")), 1);

    const tried = await repo(`Tried ${i}`);
    await wins(ChangedMeanwhile, store.noteRepoTest(tried, { ok: true, commit: "a".repeat(40) }), store.updateRepo(tried, { name: tried.name, address: url2, branch: "main" }));
    same("a try of the address before, on the new one", (await store.repoById(tried.id))?.lastCommit, null);

    const other = await repo(`Other ${i}`);
    await q("UPDATE ai_repositories SET copy_error = 'otherHistory' WHERE id = ?", other.id);
    const say = (yes: boolean) => store.acceptHistory(other.id, { same: yes, commit: "b".repeat(40), seen: source });
    same("two answers about a history written", await wins(ChangedMeanwhile, say(true), say(false)), 1);

    // A window opened before anyone read it: another address takes nobody's reading away unseen, nor does a removal.
    const edited = await repo(`Edited ${i}`);
    const mark = await store.markNow(edited);
    const chosen = () => setAccess(edited.id, { seen, wanted: { roleIds: [], teamIds: [teams[0]] } });
    same("an edit and readers from the same window", await wins(ChangedMeanwhile, store.updateRepo(edited, { name: edited.name, address: url2, branch: "main", seen: mark }), chosen()), 1);
    const gone = await repo(`Gone ${i}`);
    const goneMark = await store.markNow(gone);
    const editGone = store.updateRepo(gone, { name: gone.name, address: url2, branch: "main", seen: goneMark }).catch((e: unknown) => {
      throw e instanceof RepoGone ? new ChangedMeanwhile() : e;
    });
    same("a removal and an edit from the same window", await wins(ChangedMeanwhile, store.deleteRepo(gone.id, goneMark), editGone), 1);

    // One deploy key in three repositories, replaced everywhere from two of them at once: all with one new key.
    const key = generateDeployKey("shared");
    const sharing = [];
    for (const n of ["a", "b", "c"]) sharing.push(await store.createRepo({ name: `Shared ${i}${n}`, address: url1, branch: "main", key, createdBy: person }));
    const ids = sharing.map((x) => x.id);
    same("two replacements of a shared key written", await wins(ChangedMeanwhile, store.replaceAccess(sharing[0], generateDeployKey("one"), ids), store.replaceAccess(sharing[2], generateDeployKey("two"), [...ids].reverse())), 1);
    same("keys left after a shared one was replaced", new Set((await Promise.all(ids.map((id) => store.repoById(id)))).map((x) => x?.keyFingerprint)).size, 1);

    same("two names with one folder made", await wins(store.NameTaken, repo(`Same ${i}`), repo(`same-${i}`)), 1);

    // Two nodes answer the same person at once, over the same two repositories in another order.
    const read = [r, moved].map((x) => ({ source: { id: x.id, key: sourceKeyOf(x), name: x.name, folder: "f", deny: [], rulesId: rulesIdOf([]), remote: null, failed: false }, commit: "c".repeat(40) }));
    const d = readingFor({ id: person }, null);
    await Promise.all([d.note(read), d.note([...read].reverse()), d.note(read)]);
    const [n] = await q<{ rows: number; events: number }>("SELECT (SELECT count(*) FROM code_reads WHERE repository_id IN (?, ?))::int AS rows, (SELECT count(*) FROM audit_events WHERE action = 'code.read' AND target_id IN (?, ?))::int AS events", r.id, moved.id, String(r.id), String(moved.id));
    same("three readings of two repositories on one day", n, { rows: 2, events: 2 });
  }
  await proveTaken();
  const chain = await verifyAudit();
  same("the audit chain", chain.ok, true);
  await closeDb();
}

/** Access taken away and given back while parts of an answer are asked for. */
async function proveTaken(): Promise<void> {
  const { q } = await import("../queries/connection");
  const { openFor, setReadsRepositories } = await import("./access");
  const { moreCodeAs } = await import("./reading");
  const { readingFor } = await import("./read");
  const { useRunnerForTests: standInRunner } = await import("./runner/client");
  const { RUNNER_PROTOCOL } = await import("./runner/protocol");
  const store = await import("./repos/store");
  const { generateDeployKey } = await import("./repos/sshKey");
  const { parseSshAddress } = await import("./repos/sshAddress");
  const { sourceKeyOf } = await import("./tools");
  const one = async (text: string, ...params: unknown[]) => (await q<{ id: number }>(`${text} RETURNING id`, ...params))[0].id;

  const person = (name: string, source = "local", scim = 0) => one("INSERT INTO users (username, display_name, role, auth_source, scim_managed, created_at) VALUES (?, ?, 'member', ?, ?, 1)", name, name, source, scim);
  const team = await one("INSERT INTO teams (name, created_at) VALUES ('Readers', 1)");
  const join = (who: number) => q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, who);
  const repo = await store.createRepo({ name: "Taken", address: parseSshAddress("ssh://git@192.0.2.7:22/acme/taken.git"), branch: "main", key: generateDeployKey("k"), createdBy: await person("opener") });
  await q("UPDATE ai_repositories SET readers_url = url, deny_globs = '[]' WHERE id = ?", repo.id);
  const openTo = (to: { team?: number; role?: number }) => q("INSERT INTO code_repository_access (repository_id, team_id, role_id) VALUES (?, ?, ?)", repo.id, to.team ?? null, to.role ?? null);

  // One moment: the reader leaves the team, then the repository is opened to it. Held between the two reads.
  const late = await person("late");
  await join(late);
  const gate = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await gate.connect();
  for (let i = 0; i < rounds; i++) {
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE code_repository_access IN ACCESS EXCLUSIVE MODE");
    const asked = openFor({ id: late }, new Date(), true);
    for (let waits = 0; waits === 0; ) waits = Number((await gate.query<{ n: string }>("SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'code_repository_access'::regclass")).rows[0].n);
    await q("DELETE FROM team_members WHERE user_id = ?", late);
    await gate.query("INSERT INTO code_repository_access (repository_id, team_id) VALUES ($1, $2)", [repo.id, team]);
    await gate.query("COMMIT");
    same("someone who was never in the team while it was open to it", (await asked).ok, false);
    await join(late);
    same("the same person back in the team it is open to", (await openFor({ id: late }, new Date(), true)).ok, true);
    await q("DELETE FROM code_repository_access WHERE repository_id = ?", repo.id);
  }
  await gate.end();

  await openTo({ team });
  const role = await one("INSERT INTO roles (key, name, scope, permissions, system, created_at) VALUES ('reads-race', 'Reads', 'server', '[]', 0, 1)");
  const provider = await one("INSERT INTO identity_providers (kind, name, created_at) VALUES ('oidc', 'Corp', 1)");
  const company = async (name: string, scim: number) => {
    const id = await person(name, scim ? "scim" : "sso", scim);
    await join(id);
    await q("INSERT INTO user_identities (provider_id, user_id, subject, last_login_at, created_at) VALUES (?, ?, ?, ?, 1)", provider, id, name, Date.now());
    return id;
  };
  const inTeam = async (name: string) => {
    const id = await person(name);
    await join(id);
    return id;
  };
  await q("INSERT INTO scim_tokens (provider_id, token_hash, created_at) VALUES (?, 'race', 1)", provider);
  const ways: { what: string; who: number; take: () => Promise<unknown>; give: () => Promise<unknown> }[] = [];
  const way = (what: string, who: number, take: () => Promise<unknown>, give: () => Promise<unknown>) => ways.push({ what, who, take, give });
  const t = await inTeam("by-team");
  way("the team left", t, () => q("DELETE FROM team_members WHERE user_id = ?", t), () => join(t));
  const byRole = await person("by-role");
  const assign = () => q("INSERT INTO role_assignments (user_id, role_id) VALUES (?, ?)", byRole, role);
  await assign();
  await openTo({ role });
  way("the role taken", byRole, () => q("DELETE FROM role_assignments WHERE user_id = ?", byRole), assign);
  way("the repository closed to the team", t, () => q("DELETE FROM code_repository_access WHERE repository_id = ? AND team_id = ?", repo.id, team), () => openTo({ team }));
  const off = await inTeam("turned-off");
  way("the account turned off", off, () => q("UPDATE users SET disabled_at = 1 WHERE id = ?", off), () => q("UPDATE users SET disabled_at = NULL WHERE id = ?", off));
  way("their own choice", off, () => setReadsRepositories(off, false), () => setReadsRepositories(off, true));
  const sso = await company("by-sso", 0);
  way("the provider turned off", sso, () => q("UPDATE identity_providers SET disabled_at = 1 WHERE id = ?", provider), () => q("UPDATE identity_providers SET disabled_at = NULL WHERE id = ?", provider));
  const scim = await company("by-scim", 1);
  way("the provisioning token revoked", scim, () => q("UPDATE scim_tokens SET revoked_at = 1 WHERE provider_id = ?", provider), () => q("UPDATE scim_tokens SET revoked_at = NULL WHERE provider_id = ?", provider));
  way("what is never read changed", t, () => q("UPDATE ai_repositories SET deny_globs = '[\"docs/**\"]' WHERE id = ?", repo.id), () => q("UPDATE ai_repositories SET deny_globs = '[]' WHERE id = ?", repo.id));

  const before = await openFor({ id: t }, new Date(), true);
  if (!before.ok) throw new Error(`not open to begin with: ${before.code}`);
  const [{ rulesId }] = before.sources;
  const source = { key: sourceKeyOf(repo), branch: "main", readCommit: "c".repeat(40), committedAt: new Date(1).toISOString(), latestCommit: "c".repeat(40), rulesId };
  const part = async () => ({ status: "done" as const, text: "a part", part: 2, parts: 3, ticket: "x", stamp: "s", sources: [source], skipped: [], error: false });
  const runner = { health: async () => ({ ok: true as const, protocol: RUNNER_PROTOCOL }), read: part, more: part, leave: async () => undefined };
  standInRunner(runner as unknown as Parameters<typeof standInRunner>[0]);
  const passed = { given: 0, refused: 0 };
  for (const { what, who, take, give } of ways) {
    // Even: open. Odd: taken away. Null: being changed, so either answer is right.
    let now: number | null = 0;
    let over = false;
    const ask = async () => {
      const began = now;
      const reply = await moreCodeAs(readingFor({ id: who }, runner), { ticket: "x", part: 2 });
      if (began === null || began !== now) return;
      const open = began % 2 === 0;
      if ((reply.status === "done") !== open) throw new Error(`${what}: ${open ? "refused while open" : "given after it was taken away"}: ${JSON.stringify(reply)}`);
      passed[open ? "given" : "refused"]++;
    };
    const reader = async () => {
      while (!over) await ask();
    };
    const change = async () => {
      try {
        for (let i = 1; i <= rounds * 2; i++) {
          now = null;
          await (i % 2 ? take() : give());
          now = i;
          // One of our own, whole within it, whatever the others meet.
          await ask();
        }
      } finally {
        over = true;
      }
    };
    await Promise.all([change(), ...Array.from({ length: 6 }, reader)]);
  }
  standInRunner(null);
  console.log(`accessRace: ${ways.length} ways of taking access away: ${passed.given} parts given, ${passed.refused} refused`);
}

/** The database made, the proof in a process of its own (its connections go with it), the database dropped. */
async function withDatabase(): Promise<number> {
  const name = `ikl_access_race_${process.pid}`;
  const target = new URL(TEST_DB);
  target.pathname = `/${name}`;
  const admin = new pg.Client({ connectionString: TEST_DB.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    const env = { ...process.env, ACCESS_RACE_CHILD: "1", DATABASE_URL: target.toString(), NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off" };
    return spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--rounds", String(rounds)], { env, stdio: "inherit" }).status ?? 1;
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

if (process.env.ACCESS_RACE_CHILD) {
  await prove().then(
    () => console.log(`accessRace: ${rounds} rounds: ok`),
    (e: unknown) => {
      console.error(`accessRace: FAILED: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
  process.exit();
} else process.exitCode = await withDatabase();
