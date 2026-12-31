// Two administrators, or two nodes, at the same moment, on a real Postgres (docs/work/reference-code.md):
// what PGlite, one connection, can't show. Each pair starts from the same state: one wins and the other
// is told, readers chosen for an address never outlive it, a day's reading is one row and one event.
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
  const chain = await verifyAudit();
  same("the audit chain", chain.ok, true);
  await closeDb();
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
