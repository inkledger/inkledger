// Who is on after a dump takes the database's place, in one place for the app's restore (api/backup.ts), the
// scripts that load a dump (docker-ops.mjs) and whoever does it by hand (scripts/end-access.mjs). A dump doesn't
// know who was turned off, or erased, since it was made: the database it replaces does. So an account of the dump
// stays on only if it is on there too; when that database can't say, a person does, before anything changes.
// The same for the single sign-on providers; and none makes accounts by itself until an owner says so again:
// whoever joined and was turned off after the dump isn't in it, and would be given a new account.
import { createHash } from "node:crypto";

/**
 * The accounts of a database as it is, a JSON object each (an account is its id and when it was made: a name may
 * change). Each says the highest id ever given there, and the single sign-on providers, too.
 */
export const ACCOUNTS_NOW =
  "SELECT json_build_object('id', id, 'createdAt', created_at, 'username', username, 'on', disabled_at IS NULL, 'owner', role = 'admin', 'password', md5(coalesce(password_hash, '')), " +
  "'last', greatest(max(id) OVER (), pg_sequence_last_value(pg_get_serial_sequence('public.users', 'id')::regclass)), " +
  "'providers', (SELECT coalesce(json_agg(json_build_object('id', p.id, 'createdAt', p.created_at, 'name', p.name, 'on', p.disabled_at IS NULL) ORDER BY p.id), '[]') FROM public.identity_providers p)) AS account FROM public.users ORDER BY id";

/** pg_restore's arguments for what accountsIn reads. */
export const ACCOUNTS_IN_DUMP = ["--data-only", "--schema=public", "--table=users", "--file=-"];

/** A value as COPY writes it. */
const UNESCAPED = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const copied = (raw) => (raw === undefined || raw === "\\N" ? null : raw.replace(/\\(.)/g, (_, c) => UNESCAPED[c] ?? c));

/** The accounts a dump holds, from pg_restore's SQL for its users table. Throws when there is none: what it says can't be told. */
export function accountsIn(sql) {
  const head = /^COPY public\.users \(([^)]*)\) FROM stdin;\r?$/m.exec(sql);
  if (!head) throw new Error("the dump's accounts can't be read: it has no users table");
  const columns = head[1].split(",").map((c) => c.trim().replaceAll('"', ""));
  const accounts = [];
  for (const line of sql.slice(head.index + head[0].length + 1).split("\n")) {
    if (line === "\\.") return accounts;
    const cells = line.split("\t");
    const of = (column) => copied(cells[columns.indexOf(column)]);
    accounts.push({
      id: Number(of("id")),
      createdAt: Number(of("created_at")),
      username: of("username"),
      on: of("disabled_at") === null,
      owner: of("role") === "admin",
      password: createHash("md5").update(of("password_hash") ?? "").digest("hex"),
    });
  }
  throw new Error("the dump's accounts can't be read: it stops half way");
}

/** How an account is said: its username, or its number when it has none. */
export const accountName = (a) => a.username ?? `#${a.id}`;

/**
 * What a dump's accounts become. `now`: those of the database it replaces, null when it can't say. `stayOff`:
 * who stays off besides, as an administrator said (null: nobody asked them).
 *   known        that database is this dump's own, later or earlier: it can say who was turned off
 *   ask          on in the dump, and it can't say of these: another server's, or made after the data it holds
 *                (an older backup restored by mistake, now undone), so never erased from there
 *   off          on in the dump, turned off by the restore
 *   oldPassword  on, with the dump's password: another was set since
 *   ownerAgain   on, and an owner again: they no longer were
 *   providers    the single sign-on providers of now, on or off; null when it can't say
 *   makesAccounts  whether a provider may go on making accounts by itself (an update's rollback: accountsAfterRollback)
 *   refused      "who": nobody said who of `ask` stays off; "owner": no owner would be on; null: it may go
 */
export function accountsAfter(dump, now, stayOff = null) {
  const then = new Map((now ?? []).map((a) => [`${a.id} ${a.createdAt}`, a]));
  const nowOf = (a) => then.get(`${a.id} ${a.createdAt}`);
  const known = dump.some(nowOf);
  const last = now?.[0]?.last ?? Infinity;
  const on = dump.filter((a) => a.on);
  const ask = on.filter((a) => !known || (!nowOf(a) && a.id > last));
  const off = on.filter((a) => (!ask.includes(a) && !nowOf(a)?.on) || (stayOff?.(a) ?? false));
  const left = on.filter((a) => !off.includes(a));
  const was = (a) => (ask.includes(a) ? null : nowOf(a));
  const refused = ask.length > 0 && stayOff === null ? "who" : on.some((a) => a.owner) && !left.some((a) => a.owner) ? "owner" : null;
  return {
    known,
    on,
    ask,
    off,
    oldPassword: left.filter((a) => was(a) && was(a).password !== a.password),
    ownerAgain: left.filter((a) => was(a) && a.owner && !was(a).owner),
    providers: known ? (now[0].providers ?? null) : null,
    makesAccounts: false,
    refused,
  };
}

/** SQL that turns these accounts off, after the dump's own in its transaction: before the restore commits, so none is ever on. */
export function turnOffSql(accounts) {
  const ids = accounts.map((a) => a.id);
  if (!ids.every(Number.isSafeInteger)) throw new Error("an account without an id");
  return ids.length ? `UPDATE public.users SET disabled_at = (extract(epoch from now()) * 1000)::bigint WHERE disabled_at IS NULL AND id IN (${ids.join(", ")});\n` : "";
}

const SIGN_ON = (sql) => `DO $$ BEGIN IF to_regclass('public.identity_providers') IS NOT NULL THEN ${sql} END IF; END $$;\n`;
/** No provider makes accounts by itself until an owner turns that on again. */
export const NO_NEW_ACCOUNTS = SIGN_ON("UPDATE public.identity_providers SET jit_enabled = 0;");

/** All of it as SQL, for the restore's own transaction: the accounts, the providers off or removed since (off, none stays enforced: api/routers/sso.ts), and no account made by itself. */
export function afterSql(after) {
  const on = after.providers?.filter((p) => p.on).map((p) => [p.id, p.createdAt]);
  if (on && !on.flat().every(Number.isSafeInteger)) throw new Error("a provider without an id");
  const still = on?.length ? ` AND (id, created_at) NOT IN (${on.map((p) => `(${p.join(", ")})`).join(", ")})` : "";
  return (
    turnOffSql(after.off) +
    (on ? SIGN_ON(`UPDATE public.identity_providers SET disabled_at = (extract(epoch from now()) * 1000)::bigint, enforced = 0 WHERE disabled_at IS NULL${still};`) : "") +
    (after.makesAccounts ? "" : NO_NEW_ACCOUNTS)
  );
}

/** The names an administrator gives to --keep-off: "ann,bob", or "none". */
export function namesGiven(value) {
  const names = value.split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (!names.length || names.some((n) => !/^[^\s'"\\$;]+$/.test(n)) || (names.includes("none") && names.length > 1)) throw new Error(`--keep-off takes usernames with commas between them, or none, not "${value}"`);
  return names[0] === "none" ? [] : names;
}

/** Those names as accountsAfter's stayOff; throws for one the dump doesn't have. */
export function namedIn(dump, names) {
  const missing = names.filter((n) => !dump.some((a) => accountName(a).toLowerCase() === n));
  if (missing.length) throw new Error(`no such account in the dump: ${missing.join(", ")}`);
  return (a) => names.includes(accountName(a).toLowerCase());
}

/** The same by name alone, for a dump already loaded by hand: fails (and its transaction with it) for a name there isn't, or when no owner would be on. */
export function turnOffNamedSql(names) {
  const list = names.map((n) => `'${n}'`).join(", ");
  const named = "lower(coalesce(username, '#' || id))";
  return (
    "DO $$ BEGIN " +
    (names.length
      ? `IF (SELECT count(*) FROM public.users WHERE ${named} IN (${list})) < ${new Set(names).size} THEN RAISE EXCEPTION 'No such account: check the names given to --keep-off'; END IF; ` +
        `UPDATE public.users SET disabled_at = (extract(epoch from now()) * 1000)::bigint WHERE disabled_at IS NULL AND ${named} IN (${list}); `
      : "") +
    "IF EXISTS (SELECT 1 FROM public.users) AND NOT EXISTS (SELECT 1 FROM public.users WHERE role = 'admin' AND disabled_at IS NULL) THEN RAISE EXCEPTION 'No owner would be on: leave one out of --keep-off'; END IF; END $$;\n"
  );
}

/** What a script says of it, a line each; null when there is nothing to say. */
export function accountsSaid(after) {
  const names = (list) => list.map(accountName).join(", ");
  const shut = (after.providers ?? []).filter((p) => !p.on).map((p) => p.name);
  const lines = [
    ...(after.known ? [] : ["! Nothing here could say who was turned off since that dump: look at who is on (Settings › Users)"]),
    ...(after.off.length ? [`! Kept off, turned off or erased since that dump: ${names(after.off)}. Turn on whoever should be (Settings › Users)`] : []),
    ...(after.oldPassword.length ? [`! Their password is the dump's again, not the one set since: ${names(after.oldPassword)}. Reset it if it was changed because someone knew it (Settings › Users)`] : []),
    ...(after.ownerAgain.length ? [`! Owner again, as in the dump, and no longer were: ${names(after.ownerAgain)}. Change what they may do (Settings › Users)`] : []),
    ...(shut.length && !after.makesAccounts ? [`! Single sign-on providers kept off: ${shut.join(", ")}`] : []),
    ...(after.makesAccounts ? [] : ["! Single sign-on makes no account by itself now, where it did: turn that on again once you have looked at who is off. Whether it is enforced is the dump's: check it (Settings › Single sign-on)"]),
  ];
  return lines.length ? lines.join("\n") : null;
}
