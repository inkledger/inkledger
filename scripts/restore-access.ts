// A dump restored lets in nobody who was shut out since, and turns on nobody who was turned off: the cluster's own command (docker-update.mjs
// --cluster --restore) on deploy/cluster.yml's Postgres, started for this alone (its project, port, volume
// and folders; removed at the end). The app's own checks say what opens an account before and after.
//   pnpm exec tsx scripts/restore-access.ts       (Docker running; in scripts/races.mjs's list)
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountsAfterRollback, dumpTo, liveAccess, recreateDatabase, restoreDump } from "./lib/docker-ops.mjs";
import { accessEnded } from "./lib/end-access.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const project = `ikl-restore-${process.pid}`;
// Under the home folder: Docker on a Mac shares nothing else.
mkdirSync(join(homedir(), ".cache"), { recursive: true });
const dir = mkdtempSync(join(homedir(), ".cache/ikl-restore-"));
chmodSync(dir, 0o700);
const port = await new Promise<number>((resolve, reject) => {
  const s = createServer().on("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const a = s.address();
    s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("no port"))));
  });
});
writeFileSync(join(dir, "app.env"), "POSTGRES_PASSWORD=proof\n");
writeFileSync(join(dir, "compose.env"), "");
const env = {
  ...process.env,
  INKLEDGER_PROJECT: project,
  INKLEDGER_COMPOSE_FILE: join(ROOT, "deploy/cluster.yml"),
  INKLEDGER_COMPOSE_ENV_FILE: join(dir, "compose.env"),
  INKLEDGER_COMPOSE_OVERLAY: "",
  INKLEDGER_ENV_FILE: join(dir, "app.env"),
  INKLEDGER_AI_RUNNER_ENV_FILE: join(dir, "no-runner.env"),
  INKLEDGER_BACKUP_DIR: join(dir, "backups"),
  INKLEDGER_DB_PORT: String(port),
  INKLEDGER_SERVER_NAME: "proof.test",
  INKLEDGER_OUTCOME_FILE: join(dir, "outcome.json"),
};
const compose = (...args: string[]) => spawnSync("docker", ["compose", "-p", project, "--env-file", join(dir, "compose.env"), "-f", join(ROOT, "deploy/cluster.yml"), ...args], { cwd: ROOT, env, encoding: "utf8" });
Object.assign(process.env, { DATABASE_URL: `postgres://inkledger:proof@127.0.0.1:${port}/inkledger`, NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off" });

const problems: string[] = [];
const same = (what: string, got: unknown, wanted: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(wanted);
  console.log(`${ok ? "ok" : "not ok"} - ${what}`);
  if (!ok) problems.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
};
/** The command as an administrator runs it, every app process left stopped (there is none). */
let said = "";
function restore(dump: string, ...more: string[]): number | null {
  const r = spawnSync(process.execPath, ["scripts/docker-update.mjs", "--cluster", "--restore", dump, "--stay-stopped", ...more], { cwd: ROOT, env, encoding: "utf8" });
  if (r.status !== 0) console.log((r.stdout + r.stderr).split("\n").filter(Boolean).slice(-4).map((l) => `  | ${l}`).join("\n"));
  said = r.stdout + r.stderr;
  return r.status;
}
/** A dump loaded by hand, with the two commands docs/it/runbook-restore.md gives ("Without the app"). */
function byHand(dump: string, container: string, keepOff: string, providersOff = ""): number | null {
  const bash = (line: string) => spawnSync("bash", ["-c", line, "bash", container, dump, keepOff], { cwd: ROOT, encoding: "utf8" });
  const loaded = bash('docker exec -i "$1" pg_restore -U inkledger -d inkledger --no-owner --exit-on-error < "$2"');
  return loaded.status || bash('set -o pipefail; node scripts/end-access.mjs --keep-off "$3" | docker exec -i "$1" psql -v ON_ERROR_STOP=1 --single-transaction -U inkledger -d inkledger').status || (providersOff ? bash(`docker exec "$1" psql -v ON_ERROR_STOP=1 -U inkledger -d inkledger -c "UPDATE identity_providers SET disabled_at = extract(epoch from now()) * 1000, enforced = 0 WHERE id IN (${providersOff})"`).status : 0);
}

async function prove(): Promise<void> {
  const upped = compose("up", "-d", "--wait", "db");
  if (upped.status !== 0) throw new Error(`the database did not start: ${upped.stderr}`);
  const container = compose("ps", "-q", "db").stdout.trim();

  const { closeDb, getDb, initDb, q } = await import("../api/queries/connection");
  const { createInvite, endAccessOf, inviteUser } = await import("../api/queries/accounts");
  const { agentKeyHash, agentKeyUser, newAgentKey } = await import("../api/agent/keys");
  const { getSettings } = await import("../api/routers/settings");
  const { hashSessionId } = await import("../api/lib/security");
  const { sha256Hex } = await import("../api/lib/hash");
  const { sessionCookie } = await import("../api/lib/session");
  const { tokenProvider } = await import("../api/scim/routes");
  const { userFromRequest } = await import("../api/context");
  const { users } = await import("@db/schema");
  await initDb();
  try {
    const account = async (o: Partial<typeof users.$inferInsert>) => (await getDb().insert(users).values({ displayName: "P", ...o }).returning())[0];
    const owner = await account({ username: "the-owner", role: "admin", passwordHash: "x" });
    const ann = await account({ username: "ann", passwordHash: "x" });
    const invited = await account({ username: "invited" });
    // On in the dump; turned off, turned off and renamed, erased, and made an owner no more, since.
    const gone = await account({ username: "gone", passwordHash: "x" });
    const renamed = await account({ username: "then-name", passwordHash: "x" });
    const erased = await account({ username: "erased", passwordHash: "x" });
    const demoted = await account({ username: "demoted", role: "admin", passwordHash: "x" });
    // Nearly half of the dump: cut at a third, it stops inside this row.
    await account({ username: "large", avatarUrl: randomBytes(1_500_000).toString("hex") });
    // As much again in a table that comes after it: a dump may also stop where the accounts are whole.
    await q("CREATE TABLE zz_large (x text)");
    await q("INSERT INTO zz_large VALUES (?)", randomBytes(1_500_000).toString("hex"));
    const later = Date.now() + 86_400_000;
    const [{ id: idp }] = await q<{ id: number }>("INSERT INTO identity_providers (kind, name, jit_enabled, created_at) VALUES ('oidc', 'Corp', 1, 1) RETURNING id");
    await q("INSERT INTO identity_providers (kind, name, jit_enabled, created_at) VALUES ('oidc', 'Left', 1, 2), ('oidc', 'Removed', 1, 3)");    const scim = "ikl_scim_restore-proof-0123456789abcdef";
    const key = newAgentKey();
    const invite = (await createInvite(invited.id, owner.id)).token;
    await q("INSERT INTO invites (id, user_id, expires_at, used_at, created_at) VALUES ('used', ?, ?, 5, 1)", ann.id, later);
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", hashSessionId("ann-session"), ann.id, later);
    await q("INSERT INTO remembered_devices (id, user_id, expires_at, last_used_at, created_at) VALUES ('ann-device', ?, ?, 1, 1)", ann.id, later);
    await q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (?, 'ann-outlook', 1)", ann.id);
    await q("INSERT INTO agent_keys (user_id, key_hash, label, created_at, revoked_at) VALUES (?, ?, 'live', 1, NULL), (?, 'old', 'old', 1, 5)", ann.id, agentKeyHash(key), ann.id);
    await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, ?, 'l', ?, 1)", idp, sha256Hex(scim), owner.id);
    const shared = (await getSettings(ann.id)).shareLinkGeneration;
    const cookie = sessionCookie(new Request("http://localhost/"), "ann-session", 60).split(";")[0];

    const opens = async () => ({
      session: (await userFromRequest(new Request("http://localhost/", { headers: { cookie } }))).user !== null,
      device: (await q("SELECT 1 FROM remembered_devices")).length > 0,
      outlook: (await q("SELECT 1 FROM mail_addin_keys")).length > 0,
      agent: (await agentKeyUser(`Bearer ${key}`)) !== null,
      scim: (await tokenProvider(`Bearer ${scim}`)) !== null,
      invite: (await inviteUser(invite)) !== null,
      link: (await getSettings(ann.id)).shareLinkGeneration === shared,
    });
    const every = (yes: boolean) => ({ session: yes, device: yes, outlook: yes, agent: yes, scim: yes, invite: yes, link: yes });
    same("before the dump everything opens", await opens(), every(true));
    await q("UPDATE identity_providers SET enforced = 1 WHERE name = 'Left'");
    const dump = join(dir, "before.dump");
    if (!dumpTo(dump, container)) throw new Error("no dump");

    // Shut out since: what the dump still holds open.
    await q("UPDATE users SET disabled_at = 7 WHERE id IN (?, ?)", invited.id, gone.id);
    await q("UPDATE users SET disabled_at = 7, username = 'now-name' WHERE id = ?", renamed.id);
    await q("UPDATE users SET role = 'member' WHERE id = ?", demoted.id);
    await q("DELETE FROM users WHERE id = ?", erased.id);
    await q("UPDATE identity_providers SET disabled_at = 7 WHERE name = 'Left'");
    await q("DELETE FROM identity_providers WHERE name = 'Removed'");
    /** The single sign-on providers that are on, and those that make accounts by themselves. */
    const providers = async () => Promise.all(["disabled_at IS NULL", "jit_enabled = 1", "enforced = 1"].map(async (w) => (await q<{ name: string }>(`SELECT name FROM identity_providers WHERE ${w} ORDER BY name`)).map((p) => p.name)));
    /** Who can sign in, by the names the database has. */
    const on = async () => (await q<{ username: string }>("SELECT username FROM users WHERE disabled_at IS NULL AND username <> 'large' ORDER BY username")).map((u) => u.username);
    const left = ["ann", "demoted", "the-owner"];
    same("turned off after the dump", await on(), left);
    await q("UPDATE users SET password_hash = 'y' WHERE id = ?", ann.id);
    const shutOut = (id: number) => getDb().transaction((tx) => endAccessOf(tx, id));
    await shutOut(ann.id);
    await q("UPDATE scim_tokens SET revoked_at = 7");
    await q("DELETE FROM invites WHERE used_at IS NULL");
    same("shut out after the dump", await opens(), every(false));

    // The app's processes stop before a restore and start again on what it left.
    const stopped = async <T>(work: () => T): Promise<T> => {
      await closeDb();
      const done = work();
      await initDb();
      return done;
    };
    same("--cluster --restore ends well", await stopped(() => restore(dump)), 0);
    same("restored: nothing the dump held opens", await opens(), every(false));
    same("restored: whoever was turned off, renamed or not, or erased since is off", await on(), left);
    same("and it names them, whose password is the old one, and who is an owner again", said.split("\n").filter((l) => l.startsWith("!") && !l.includes("ingle sign-on")).map((l) => l.split(": ")[1]?.split(".")[0]), ["invited, gone, then-name, erased", "ann", "demoted"]);
    same("restored: a key revoked before the dump keeps its date, a used invite stays", [await q("SELECT revoked_at FROM agent_keys WHERE key_hash = 'old'"), await q("SELECT id FROM invites")], [[{ revoked_at: 5 }], [{ id: "used" }]]);

    same("restored: a provider off or removed since is off, none makes accounts by itself, and one off is not enforced", [await providers(), said.includes("providers kept off: Left"), said.includes("makes no account by itself")], [[["Corp"], [], []], true, true]);

    // The same dump by hand, as the runbook says it.
    const emptied = () =>
      recreateDatabase((cmd, args) => {
        if (spawnSync(cmd, args, { stdio: "ignore" }).status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
      }, (sql) => ["exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "postgres", "-c", sql]);
    same("by hand: both commands end well", await stopped(() => (emptied(), byHand(dump, container, "invited,gone,then-name,erased", `${idp + 1}, ${idp + 2}`))), 0);
    same("by hand: nothing the dump held opens", await opens(), every(false));
    same("by hand: whoever was named is off", await on(), left);
    same("by hand: a provider off or removed since is off, none makes accounts by itself, and one off is not enforced", await providers(), [["Corp"], [], []]);
    for (const [what, names] of [["nobody named", ""], ["a name there isn't", "nobody-here"], ["every owner named", "the-owner,demoted"]])
      same(`by hand, ${what}: refused, and nothing of it is done`, await stopped(() => (emptied(), byHand(dump, container, names) !== 0)).then(async (failed) => [failed, (await opens()).device, (await on()).includes("gone")]), [true, true, true]);
    same("by hand, nobody was turned off: said, and done", [await stopped(() => (emptied(), byHand(dump, container, "none"))), (await opens()).device, (await on()).includes("gone")], [0, false, true]);

    // A database that can't say who was turned off since: nothing is touched until someone does.
    const files = () => readdirSync(join(dir, "backups")).filter((f) => f.endsWith(".dump")).length;
    const unsaid = await stopped(() => {
      emptied();
      const before = files();
      return [restore(dump) === 0, files() - before, said.includes("--keep-off"), said.includes("gone"), restore(dump, "--keep-off", "nobody-here") === 0, restore(dump, "--keep-off", "gone,invited,then-name,erased")];
    });
    same("an empty database: refused, naming who is on in the dump, then done once told who stays off", unsaid, [false, 0, true, true, false, 0]);
    same("told who stays off: they are", [await on(), await opens()], [left, every(false)]);
    await q("UPDATE users SET created_at = created_at + 1");
    same("another server's database: refused too", await stopped(() => [restore(dump) === 0, said.includes("--keep-off")]), [false, true]);
    await q("UPDATE users SET created_at = created_at - 1");
    await q("UPDATE users SET disabled_at = 7 WHERE role = 'admin'");
    same("no owner would be on: refused", await stopped(() => [restore(dump) === 0, said.includes("No owner would be on")]), [false, true]);
    await q("UPDATE users SET disabled_at = NULL WHERE role = 'admin'");

    // The app's own restore (a server running alone), its tools run in the database's container on this same dump.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // The dump on its input, in place of its path; the address is the container's own.
    writeFileSync(join(bin, "pg_restore"), `#!/bin/bash\nfile="\${!#}"\nexec docker exec -i ${container} pg_restore "\${@:1:$#-1}" < "$file"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "psql"), `#!/bin/bash\nexec docker exec -i ${container} psql "\${@:1:$#-1}" -U inkledger -d inkledger\n`, { mode: 0o755 });
    writeFileSync(join(bin, "pg_dump"), `#!/bin/bash\nfor a in "$@"; do case "$a" in --file=*) out="\${a#--file=}";; esac; done\nexec docker exec ${container} pg_dump -U inkledger -Fc inkledger > "$out"\n`, { mode: 0o755 });
    Object.assign(process.env, { BACKUP_DIR: join(dir, "app-backups"), AUDIT_DIR: join(dir, "audit"), PG_RESTORE_BIN: join(bin, "pg_restore"), PSQL_BIN: join(bin, "psql"), PG_DUMP_BIN: join(bin, "pg_dump") });
    mkdirSync(join(dir, "app-backups"));
    const NAME = "inkledger-20260101-000000.dump";
    writeFileSync(join(dir, "app-backups", NAME), readFileSync(dump));
    const { restoreBackup, restorePreview } = await import("../api/backup");
    await q("UPDATE users SET username = 'now-name', disabled_at = 7 WHERE id = ?", renamed.id);
    await q("UPDATE users SET disabled_at = 7 WHERE id IN (?, ?)", gone.id, invited.id);
    await q("UPDATE users SET role = 'member' WHERE id = ?", demoted.id);
    await q("UPDATE users SET password_hash = 'y' WHERE id = ?", ann.id);
    await q("DELETE FROM users WHERE id = ?", erased.id);
    const expected = { keptOff: ["invited", "gone", "then-name", "erased"], oldPassword: ["ann"], ownerAgain: ["demoted"], providersOff: ["Left"] };
    await q("UPDATE identity_providers SET disabled_at = CASE WHEN name = 'Left' THEN 7 END");
    same("the app says before what it will do", await restorePreview(NAME), { ...expected, ask: null, owner: true });
    same("the app's restore does it", (await restoreBackup(NAME)).accounts, expected);
    same("the app's restore: nothing the dump held opens, whoever was off is off", [await opens(), await on()], [every(false), left]);
    same("the app's restore: a provider off since is off, none makes accounts by itself, and one off is not enforced", await providers(), [["Corp", "Removed"], [], []]);
    await q("UPDATE users SET created_at = created_at + 1");
    same("the app, on another server's data: refused", await restoreBackup(NAME).then(() => "done", (e: Error & { kind?: string }) => e.kind), "accounts");
    same("the app, told who stays off", [(await restoreBackup(NAME, { stayOff: [gone.id, invited.id] })).accounts.keptOff, await on()], [["invited", "gone"], ["ann", "demoted", "erased", "the-owner", "then-name"]]);

    // A dump cut short while a table is being read: nothing of it stays, whatever it had loaded so far.
    const whole = readFileSync(dump);
    const cut = join(dir, "cut.dump");
    const cutAt = (share: number) => writeFileSync(cut, whole.subarray(0, Math.floor(whole.length * share)));
    cutAt(0.33);
    same("a dump cut short among its accounts: refused, with nothing changed", [await stopped(() => restore(cut) === 0), (await on()).length > 0], [false, true]);
    cutAt(0.8);
    const again = await stopped(() => {
      same("a dump cut short later is a failed restore", restore(cut) === 0, false);
      const tables = spawnSync("docker", ["exec", container, "psql", "-U", "inkledger", "-d", "inkledger", "-Atc", "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'"], { encoding: "utf8" });
      same("and leaves an empty database, not one that lets in", tables.stdout.trim(), "0");
      // The run dumped what was there before loading anything.
      const safety = readdirSync(join(dir, "backups")).filter((f) => f.endsWith(".dump")).sort();
      // The database is empty now: it can't say who was turned off since that dump, made a moment ago. Nobody.
      return restore(join(dir, "backups", safety.at(-1) ?? ""), "--keep-off", "none");
    });
    same("the dump taken first brings it back", [again, (await q("SELECT 1 FROM users WHERE username = 'ann'")).length], [0, 1]);

    // An update's rollback (docker-update.mjs, docker-cluster.mjs) loads the dump it made a moment before:
    // as it was when nobody was shut out meanwhile, ending access when someone was or nobody can say.
    const back = (endAccess: boolean) => {
      const after = accountsAfterRollback(update, container);
      emptied();
      restoreDump(update, container, { endAccess, after });
    };
    await q("UPDATE identity_providers SET enforced = 0, jit_enabled = CASE name WHEN 'Corp' THEN 1 ELSE 0 END");
    const fresh = newAgentKey();
    await q("INSERT INTO agent_keys (user_id, key_hash, label, created_at) VALUES (?, ?, 'fresh', 1)", ann.id, agentKeyHash(fresh));
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('kept', ?, ?, 1)", owner.id, later);
    const update = join(dir, "update.dump");
    if (!dumpTo(update, container)) throw new Error("no dump");
    const then = liveAccess(container);
    same("the dump's access is read", [then?.includes(`agent_keys ${agentKeyHash(fresh)}`), then?.includes("sessions kept")], [true, true]);
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('newer', ?, ?, 1)", owner.id, later);
    const quiet = accessEnded(then, liveAccess(container));
    same("nobody shut out since: nothing ends", quiet, false);
    await stopped(() => back(quiet));
    same("rolled back: the key still opens, and a provider that makes accounts goes on", [(await agentKeyUser(`Bearer ${fresh}`)) !== null, (await providers())[1]], [true, ["Corp"]]);
    await shutOut(ann.id);
    const since = accessEnded(then, liveAccess(container));
    same("a key revoked since: access ends", since, true);
    await stopped(() => back(since));
    same("rolled back: the key stays revoked", [(await agentKeyUser(`Bearer ${fresh}`)) !== null, await q("SELECT id FROM sessions")], [false, []]);
    // Turned off meanwhile with nothing open, so that no key or session says it.
    const quietOne = await account({ username: "quiet" });
    if (!dumpTo(update, container)) throw new Error("no dump");
    const open = liveAccess(container);
    await q("UPDATE users SET disabled_at = 7 WHERE id = ?", quietOne.id);
    await stopped(() => back(accessEnded(open, liveAccess(container))));
    same("rolled back: an account turned off meanwhile is off", (await on()).includes("quiet"), false);

    // An older dump restored by mistake, then undone with the one taken first: whoever came between the two
    // isn't in the data of now, which can't say they were erased. It asks, and lets them back in.
    await q("UPDATE users SET disabled_at = NULL WHERE id = ?", quietOne.id);
    const newest = join(dir, "newest.dump");
    if (!dumpTo(newest, container)) throw new Error("no dump");
    const undone = await stopped(() => [restore(dump), restore(newest), said.includes("quiet"), said.includes("erased"), restore(newest, "--keep-off", "none")]);
    same("a mistaken restore undone: it asks about whoever came after, and only them", undone, [0, 1, true, false, 0]);
    same("and they are back", (await on()).includes("quiet"), true);
    same("a database that can't say ends access too", accessEnded(then, liveAccess("no-such-container")), true);
  } finally {
    await closeDb();
  }
}

try {
  await prove();
} catch (e) {
  problems.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  compose("down", "-v", "--remove-orphans");
  rmSync(dir, { recursive: true, force: true });
}
for (const p of problems) console.error("restore-access: " + p);
console.log(problems.length ? "restore-access: FAILED" : "restore-access: ok");
process.exit(problems.length ? 1 : 0);
