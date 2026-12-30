import { describe, it, expect, beforeAll, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { HttpBindings } from "@hono/node-server";
import { getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

process.env.DATABASE_URL = ":memory:";

/**
 * E6 (GDPR): a person's data exported (users.exportData) and erased (users.erase). The
 * seeding is driven by the schema, not by the policy map: every table the map calls a
 * person's gets a row for Ann (exported, then erased) and one for Bob (never touched).
 */

type Row = Record<string, unknown>;
const q = async <T = Row>(text: string, ...params: unknown[]): Promise<T[]> => (await import("../queries/connection")).q<T>(text, ...params);
const one = async <T = Row>(text: string, ...params: unknown[]): Promise<T> => (await q<T>(text, ...params))[0];

/** A string seeded into a person's row, findable in an export (and never in another's). */
const mark = (uid: number) => `<<u${uid}>>`;
/** A question on a plan, as issue_work.questions keeps it. */
const question = (id: string, askedBy: number, answeredBy: number | null) => ({ id, text: `question ${id}`, askedBy, askedAt: 1, answer: answeredBy === null ? null : `answer ${id}`, answeredBy, answeredAt: answeredBy === null ? null : 2 });
/** A secret seeded into a column that must never leave in an export (every one kept, to look for). */
const sentinels: string[] = [];
const sentinel = (uid: number, t: string, c: string) => {
  const s = `SENTINEL-${uid}-${t}-${c}`;
  sentinels.push(s);
  return s;
};

/** Column values a table's constraints need (the generic values break a CHECK). */
const desktop = { device_class: "desktop" };
const OVERRIDES: Record<string, Row> = {
  // A person's own AI policy: for them, not for a role (exactly one of the two).
  ai_user_policies: { role_id: null },
  agent_activity: { bucket: "you", started_at: 1, ended_at: 2 },
  decisions: { state: "open" },
  feedback: { type: "idea", status: "new", share_state: null },
  feedback_comments: { origin: "user" },
  ideas: { state: "raw" },
  issue_history_reads: { state: "pending" },
  issue_work_removed: { kind: "plan" },
  mail_copies: { mode: "body", source: "eml" },
  mail_copy_reads: { via: "view" },
  mails: { source: "eml" },
  markdown_note_versions: { origin: "auto" },
  markdown_notes: { kind: "note" },
  module_offers: { team_id: null },
  status_policies: { team_id: null, situation: "started" },
  planned_entries: { kind: "travel", starts_at: 1, ends_at: 2 },
  project_status_areas: { area: "active" },
  team_members: { role: "member" },
  workspace_descriptors: desktop,
  workspace_discovery: desktop,
  workspace_drafts: { ...desktop, status: "editing" },
  workspace_flow_aggregates: { ...desktop, origin: "local" },
  workspace_flow_events: desktop,
  workspace_flow_feedback: { status: "unconfirmed" },
  workspace_flow_imports: desktop,
  workspace_imports: desktop,
  workspace_operations: desktop,
  workspace_prepared: desktop,
  workspace_presentations: { ...desktop, status: "stable" },
  workspace_revisions: { ...desktop, status: "committed" },
};

type Column = { column_name: string; data_type: string; is_nullable: "YES" | "NO"; column_default: string | null };

let annId = 0;
let bobId = 0;
let rootId = 0;
/** Rows of the server's own tables a person's rows point at (a team, a role). */
const globals = new Map<string, Row>();
/** Seeded rows: table -> user id -> the row. */
const seeded = new Map<string, Map<number, Row>>();

async function columnsOf(table: string): Promise<Column[]> {
  return q<Column>("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position", table);
}

function valueFor(c: Column, table: string, uid: number): unknown {
  switch (c.data_type) {
    case "integer":
    case "bigint":
    case "smallint":
    case "numeric":
    case "real":
    case "double precision":
      return 1;
    case "boolean":
      return true;
    case "bytea":
      return Buffer.from(mark(uid));
    case "json":
    case "jsonb":
      return "{}";
    case "uuid":
      return randomUUID();
    case "date":
      return "2026-01-01";
    default:
      if (c.data_type.startsWith("timestamp")) return new Date();
      return `${table}.${c.column_name}.${mark(uid)}`;
  }
}

/** The tables to seed, parents first: every person's table, the connections, and their parents. */
async function seedOrder(): Promise<string[]> {
  const { USER_DATA } = await import("./policy");
  const want = new Set(Object.entries(USER_DATA).filter(([, p]) => p.kind === "user" || p.kind === "child").map(([n]) => n));
  want.add("connections");
  const { tableOf } = await import("./policy");
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const fk of getTableConfig(tableOf(n)).foreignKeys) {
      const target = getTableName(fk.reference().foreignTable);
      if (target !== n && want.has(target)) visit(target);
    }
    out.push(n);
  };
  for (const n of [...want].sort()) visit(n);
  return out;
}

/** One row of `table` for account `uid`: every FK to a seeded row of theirs, secrets as sentinels. */
async function seedRow(table: string, uid: number): Promise<void> {
  const { tableOf, SECRET_LIKE } = await import("./policy");
  const cols = await columnsOf(table);
  const values: Row = {};
  const fkCols = new Set<string>();
  for (const fk of getTableConfig(tableOf(table)).foreignKeys) {
    const ref = fk.reference();
    const target = getTableName(ref.foreignTable);
    if (target === table) continue;
    const parent = target === "users" ? { id: uid } : (seeded.get(target)?.get(uid) ?? globals.get(target));
    if (!parent) continue;
    ref.columns.forEach((c, i) => {
      fkCols.add(c.name);
      // created_by and the like point at the account itself.
      values[c.name] = c.name === "user_id" ? uid : parent[ref.foreignColumns[i].name];
    });
  }
  for (const c of cols) {
    if (c.column_name in values) continue;
    if (c.column_name === "user_id") values.user_id = uid;
    else if (SECRET_LIKE.test(c.column_name) && c.data_type === "text") values[c.column_name] = sentinel(uid, table, c.column_name);
    else if (SECRET_LIKE.test(c.column_name) && c.data_type === "bytea") values[c.column_name] = Buffer.from(sentinel(uid, table, c.column_name));
    else if (c.is_nullable === "NO" && c.column_default === null) values[c.column_name] = valueFor(c, table, uid);
  }
  Object.assign(values, OVERRIDES[table] ?? {});
  const names = Object.keys(values);
  try {
    const row = await one(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING *`, ...names.map((n) => values[n]));
    if (!seeded.has(table)) seeded.set(table, new Map());
    seeded.get(table)!.set(uid, row);
  } catch (e) {
    // Some rows come by themselves (a trigger, a default per account): that one is theirs.
    const keys = Object.keys(values).filter((k) => k === "user_id" || fkCols.has(k));
    const [existing] = /duplicate key/.test(String(e)) && keys.length > 0 ? await q(`SELECT * FROM "${table}" WHERE ${keys.map((k) => `"${k}" = ?`).join(" AND ")}`, ...keys.map((k) => values[k])) : [];
    if (!existing) throw new Error(`seeding ${table}: ${String(e)} with ${JSON.stringify(values)}`, { cause: e });
    if (!seeded.has(table)) seeded.set(table, new Map());
    seeded.get(table)!.set(uid, existing);
  }
}

async function account(username: string, displayName: string, role: "admin" | "member", permissions: string[] = [], roleKey?: string): Promise<number> {
  const [r] = roleKey ? await q<{ id: number }>("SELECT id FROM roles WHERE key = ?", roleKey) : [];
  return (await one<{ id: number }>("INSERT INTO users (username, display_name, email, role, role_id, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, 1) RETURNING id", username, displayName, username + "@example.com", role, r?.id ?? null, JSON.stringify(permissions))).id;
}

async function cookieOf(id: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", createHash("sha256").update(token).digest("hex"), id, Date.now() + 3_600_000, Date.now());
  const { sessionCookie } = await import("../lib/session");
  return sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0];
}

async function callerOf(id: number) {
  const { appRouter } = await import("../router");
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  const [user] = await getDb().select().from(users).where(eq(users.id, id));
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: "dev-" + String(id) });
}

let app: { request: (url: string, init?: RequestInit) => Response | Promise<Response> };
const exportOf = (cookie: string, id: number) => app.request(`http://localhost/api/users/${id}/export`, { headers: { cookie } });

async function unzip(res: Response): Promise<Map<string, string>> {
  const { readZip } = await import("../lib/zip");
  return new Map(readZip(new Uint8Array(await res.arrayBuffer())).map((e) => [e.name, e.data.toString("utf8")]));
}

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  rootId = await account("root", "Root Owner", "admin", [], "owner");
  annId = await account("ann", "Ann Example", "member");
  bobId = await account("bob", "Bob Other", "member");
  globals.set("teams", await one("INSERT INTO teams (name, created_at) VALUES ('Team', 1) RETURNING *"));
  globals.set("roles", await one("SELECT * FROM roles WHERE key = 'auditor'"));
  globals.set("identity_providers", await one("INSERT INTO identity_providers (kind, name, created_at) VALUES ('oidc', 'IdP', 1) RETURNING *"));
  // The organisation's Claude key (the server's) that people are assigned to.
  globals.set("ai_org_keys", await one("INSERT INTO ai_org_keys (name, sealed_key, key_last4, created_by, created_at, updated_at) VALUES ('Team', 'sealed-org-key', 'abcd', ?, 1, 1) RETURNING *", rootId));
  // A repository of the server's, that people read copies of (code_reads).
  globals.set("ai_repositories", await one("INSERT INTO ai_repositories (name, url, host, sealed_private_key, public_key, key_fingerprint, created_at, updated_at) VALUES ('shop', 'ssh://git@git.example/shop.git', 'git.example', 'sealed', 'ssh-ed25519 AAAA', 'SHA256:x', 1, 1) RETURNING *"));
  // A chat Ann and Bob are both in (shared: no one's own), with a line of the owner's they react to.
  globals.set("chat_threads", await one("INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, created_at, last_message_at) VALUES (?, 'jira', 'https://jira.example', '1', 'APP-1', 1, 1) RETURNING *", rootId));
  globals.set("chat_messages", await one("INSERT INTO chat_messages (thread_id, author_id, body, created_at) VALUES (?, ?, 'hello', 1) RETURNING *", globals.get("chat_threads")!.id, rootId));
  for (const t of await seedOrder()) {
    await seedRow(t, annId);
    await seedRow(t, bobId);
  }
  // Ann's words and a file in the shared chat: exported as hers (chat.json), left nameless when she is erased.
  const sharedChat = globals.get("chat_threads")!.id;
  const annLine = await one<{ id: number }>("INSERT INTO chat_messages (thread_id, author_id, body, created_at) VALUES (?, ?, ?, 2) RETURNING id", sharedChat, annId, mark(annId));
  await q("INSERT INTO chat_files (thread_id, message_id, uploader_id, name, content_type, size, data, created_at) VALUES (?, ?, ?, ?, 'text/plain', 3, ?, 2)", sharedChat, annLine.id, annId, mark(annId) + ".txt", Buffer.from(sentinel(annId, "chat_files", "data")));
  // AI analyses are shared (ai_analyses): Ann's own, one done and one waiting, are exported as hers; Bob's isn't.
  const connOf = async (id: number) => (await one<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", id)).id;
  const analysis = (by: number, conn: number, key: string, status: string, result: string | null) =>
    q("INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, result, created_at) VALUES ('jira', 'https://jira.example', ?, ?, 'APP', ?, ?, 'manual', 'simulator', ?, 1, ?, 1)", `${key}-id`, key, by, conn, status, result);
  await analysis(annId, await connOf(annId), "APP-2", "done", JSON.stringify({ summary: mark(annId) }));
  await analysis(annId, await connOf(annId), "APP-3", "queued", null);
  await analysis(bobId, await connOf(bobId), "APP-4", "done", JSON.stringify({ summary: mark(bobId) }));
  await q("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, created_by, created_at, updated_at) VALUES ('jira', 'https://jira.example', 'APP', ?, 1, 1)", rootId);
  // Issue work is shared (issue_work): Ann's plan, with her session, is exported as hers; Bob's isn't. The issue's shared notes and a team tag name her.
  // Questions on them name who asked and answered: Ann asked on hers (Bob answered), and answered one on Root's.
  const work = (by: number, n: number, questions: unknown[] = []) =>
    q("INSERT INTO issue_work (tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, plan_text, session_id, session_title, project, source_id, questions, created_at, updated_at) VALUES ('jira', 'https://jira.example', 'APP-5-id', 'APP-5', 'plan', ?, ?, 'approved', ?, ?, ?, ?, ?, ?, 1, 1)", n, by, mark(by), `sess-${by}`, `title-${by}`, `proj-${by}`, `src-${by}`, JSON.stringify(questions));
  await work(annId, 1, [question("a1", annId, bobId)]);
  await work(bobId, 2);
  await work(rootId, 3, [question("r1", rootId, annId), question("r2", rootId, null)]);
  await q("INSERT INTO issue_work_issues (tracker_type, tracker_base, remote_id, issue_key, description, updated_by, updated_at) VALUES ('jira', 'https://jira.example', 'APP-5-id', 'APP-5', 'shared', ?, 1)", annId);
  await q("INSERT INTO issue_work_tags (team_id, tag, meaning, created_by, created_at) VALUES (?, 'perf', 'shared', ?, 1)", globals.get("teams")!.id, annId);
  // Questionnaires are shared by link: Ann's own, answered by Bob; and Bob's, answered by Ann.
  for (const [author, answerer] of [[annId, bobId], [bobId, annId]]) {
    const { id } = await one<{ id: string }>("INSERT INTO questionnaires (tracker_type, tracker_base, remote_id, issue_key, definition, author_id, created_at, updated_at) VALUES ('jira', 'https://jira.example', ?, 'APP-5', ?, ?, 1, 1) RETURNING id", `q-${author}`, JSON.stringify({ title: mark(author) }), author);
    await q("INSERT INTO questionnaire_answers (questionnaire_id, field_id, value, answered_by, answered_at) VALUES (?, 'q', ?, ?, 1)", id, mark(answerer), answerer);
  }
  const { record, recordSystem, flushAudit } = await import("../lib/audit");
  const req = new Request("http://localhost/", { headers: { "user-agent": "test", "x-forwarded-for": "203.0.113.7" } });
  await record({ req, remoteAddress: "203.0.113.7", user: { id: annId, username: "ann", displayName: "Ann Example" } }, "auth.signIn", { target: { type: "user", id: annId, ownerUserId: annId }, after: { method: "password", username: "ann" } });
  await record({ req, remoteAddress: "198.51.100.9", user: { id: rootId, username: "root", displayName: "Root Owner" } }, "users.rename", { target: { type: "user", id: annId, ownerUserId: annId }, before: { username: "ann", displayName: "Ann Example" }, after: { username: "ann", displayName: "Ann Example" } });
  await record({ req, user: { id: bobId, username: "bob", displayName: "Bob Other" } }, "auth.signIn", { target: { type: "user", id: bobId, ownerUserId: bobId }, after: { method: "password", username: "bob" } });
  await recordSystem({ kind: "system", label: "retention" }, "audit.purge", { after: { deleted: 0 } });
  // Through the real procedures: a failed sign-in, and a team change naming Ann only by username.
  const { appRouter } = await import("../router");
  const anonymous = appRouter.createCaller({ req, resHeaders: new Headers(), user: null, sessionId: null, deviceId: "dev-anon" });
  await anonymous.auth.login({ username: "ann", password: "a wrong password, long enough" }).catch(() => undefined);
  await (await callerOf(rootId)).teams.setMember({ teamId: Number(globals.get("teams")!.id), userId: annId, role: "lead" });
  await flushAudit();
  const { Hono } = await import("hono");
  const { registerUserDataRoutes } = await import("./routes");
  const hono = new Hono<{ Bindings: HttpBindings }>();
  registerUserDataRoutes(hono);
  app = hono;
}, 120_000);

describe("the map of a person's data", () => {
  it("places every table of the schema", async () => {
    const { USER_DATA, TABLES } = await import("./policy");
    expect(Object.keys(USER_DATA).sort()).toEqual([...TABLES.keys()].sort());
  });

  it("calls every table with a user_id column a person's (users and connections apart)", async () => {
    const { USER_DATA, TABLES } = await import("./policy");
    const wrong = [...TABLES].filter(([n, t]) => getTableConfig(t).columns.some((c) => c.name === "user_id") && n !== "connections" && USER_DATA[n]?.kind !== "user").map(([n]) => n);
    expect(wrong).toEqual([]);
  });

  it("knows every other reference to an account or a connection", async () => {
    const { USER_DATA, TABLES } = await import("./policy");
    const odd: string[] = [];
    for (const [n, t] of TABLES) {
      for (const fk of getTableConfig(t).foreignKeys) {
        const target = getTableName(fk.reference().foreignTable);
        const cols = fk.reference().columns.map((c) => c.name);
        const p = USER_DATA[n];
        if (target === "users" && !cols.includes("user_id") && fk.onDelete !== "set null") odd.push(`${n}.${cols.join("+")} -> users`);
        // A connection reference that doesn't cascade must sit in a person's table (emptied before the connections go).
        if (target === "connections" && fk.onDelete !== "cascade" && fk.onDelete !== "set null" && p?.kind !== "user") odd.push(`${n}.${cols.join("+")} -> connections`);
      }
    }
    expect(odd).toEqual([]);
    // A child goes with its parent: the reference it is reached by cascades.
    for (const [n, p] of Object.entries(USER_DATA)) {
      if (p.kind !== "child") continue;
      const fk = getTableConfig(TABLES.get(n)!).foreignKeys.find((f) => getTableName(f.reference().foreignTable) === p.parent && f.reference().columns.some((c) => c.name === p.via));
      expect.soft(fk?.onDelete, n).toBe("cascade");
      expect.soft(USER_DATA[p.parent]?.kind === "user" || p.parent === "connections", n).toBe(true);
    }
  });

  it("never exports a column that may hold a secret", async () => {
    const { USER_DATA, TABLES, SECRET_LIKE, isSkipped } = await import("./policy");
    const leaks: string[] = [];
    for (const [n, p] of Object.entries(USER_DATA)) {
      if ((p.kind !== "user" && p.kind !== "child") || isSkipped(p.export)) continue;
      const omit = p.export.omit ?? [];
      for (const c of getTableConfig(TABLES.get(n)!).columns) if (SECRET_LIKE.test(c.name) && !omit.includes(c.name)) leaks.push(`${n}.${c.name}`);
    }
    expect(leaks).toEqual([]);
  });

  it("empties a table before the ones it points at without cascading", async () => {
    const { USER_DATA } = await import("./policy");
    const { eraseOrder } = await import("./erase");
    const order = eraseOrder();
    expect([...order].sort()).toEqual(Object.entries(USER_DATA).filter(([, p]) => p.kind === "user").map(([n]) => n).sort());
    const { tableOf } = await import("./policy");
    const late: string[] = [];
    for (const n of order) {
      for (const fk of getTableConfig(tableOf(n)).foreignKeys) {
        const target = getTableName(fk.reference().foreignTable);
        const blocking = fk.onDelete === undefined || fk.onDelete === "no action" || fk.onDelete === "restrict";
        if (blocking && target !== n && order.includes(target) && order.indexOf(n) > order.indexOf(target)) late.push(`${n} -> ${target}`);
      }
    }
    expect(late).toEqual([]);
  });
});

describe("exporting a person's data", () => {
  it("is a ZIP of every table of theirs, their rows only, without secrets", async () => {
    const res = await exportOf(await cookieOf(annId), annId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const files = await unzip(res);
    const manifest = JSON.parse(files.get("manifest.json")!) as { files: { name: string; rows: number }[]; notExported: { table: string }[] };
    // The snapshot names every file and how many rows it held (Ann's: one each, two role assignments as a lead too).
    expect({ files: manifest.files, notExported: manifest.notExported.map((x) => x.table) }).toMatchSnapshot();
    const { USER_DATA, isSkipped } = await import("./policy");
    for (const [n, p] of Object.entries(USER_DATA)) {
      if ((p.kind !== "user" && p.kind !== "child") || isSkipped(p.export)) continue;
      const rows = JSON.parse(files.get(`data/${n}.json`) ?? "null") as Row[] | null;
      expect.soft(rows?.length ?? 0, n).toBeGreaterThanOrEqual(1);
      if (p.kind === "user") expect.soft(rows?.[0]?.user_id, n).toBe(annId);
    }
    const all = [...files.values()].join("\n");
    expect(all).toContain(mark(annId));
    expect(all).not.toContain(mark(bobId));
    expect(sentinels.length).toBeGreaterThan(3);
    for (const s of sentinels) {
      expect.soft(all).not.toContain(s);
      expect.soft(all).not.toContain(Buffer.from(s).toString("base64"));
    }
    expect(all).not.toContain("password_hash");
    const account = JSON.parse(files.get("account.json")!) as Row;
    expect(account).toMatchObject({ id: annId, username: "ann", displayName: "Ann Example" });
    expect(account).not.toHaveProperty("passwordHash");
    const conns = JSON.parse(files.get("connections.json")!) as Row[];
    expect(conns).toHaveLength(1);
    expect(conns[0]).not.toHaveProperty("encrypted_secret");
    const events = JSON.parse(files.get("audit_events.json")!) as { action: string; actorUserId: number | null; ip: string | null }[];
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["auth.signIn", "auth.signInFailed", "users.rename", "teams.setMember"]));
    // Someone else's address is the audit log's (viewAudit), not the person's.
    expect(events.filter((e) => e.actorUserId !== annId).map((e) => e.ip)).toEqual(events.filter((e) => e.actorUserId !== annId).map(() => null));
    expect(events.find((e) => e.action === "auth.signIn")?.ip).toBe("203.0.113.7");
    expect(files.get("data/worklogs.csv")).toMatch(/^id,uuid,user_id/);
    // Her plans and resolutions, with her own session; not Bob's.
    const work = JSON.parse(files.get("work.json")!) as Row[];
    expect(work.map((w) => [w.author_id, w.plan_text, w.session_id])).toEqual([[annId, mark(annId), `sess-${annId}`]]);
    // With its questions, as they are kept.
    expect(JSON.parse(String(work[0].questions))).toEqual([expect.objectContaining({ id: "a1", askedBy: annId, answeredBy: bobId })]);
    // The questionnaires she made and the answers she gave, on Bob's too; not his answer on hers.
    const asked = JSON.parse(files.get("questionnaires.json")!) as { created: Row[]; answers: Row[] };
    expect(asked.created.map((r) => r.author_id)).toEqual([annId]);
    expect(asked.answers.map((r) => r.value)).toEqual([mark(annId)]);
  });

  it("is anyone's own; someone else's takes exportUserData, and every one is recorded", async () => {
    const { flushAudit } = await import("../lib/audit");
    expect((await exportOf(await cookieOf(bobId), annId)).status).toBe(403);
    expect((await exportOf(await cookieOf(await account("ita", "IT", "member", [], "it-admin")), annId)).status).toBe(403);
    expect((await exportOf("nope=1", annId)).status).toBe(401);
    const dpo = await account("dpo", "Data Officer", "member", ["exportUserData"]);
    expect((await exportOf(await cookieOf(dpo), annId)).status).toBe(200);
    expect((await exportOf(await cookieOf(dpo), 999_999)).status).toBe(404);
    await flushAudit();
    const rows = await q<{ actor_user_id: number; outcome: string; target_owner_user_id: number }>("SELECT actor_user_id, outcome, target_owner_user_id FROM audit_events WHERE action = 'users.exportData' ORDER BY id");
    expect(rows).toEqual(
      expect.arrayContaining([
        { actor_user_id: annId, outcome: "ok", target_owner_user_id: annId },
        { actor_user_id: bobId, outcome: "denied", target_owner_user_id: annId },
        { actor_user_id: dpo, outcome: "ok", target_owner_user_id: annId },
      ]),
    );
  });
});

describe("erasing a person's data", () => {
  it("takes eraseUserData, an owner, the username typed, and never one's own account", async () => {
    const plain = await callerOf(bobId);
    await expect(plain.users.erase({ id: annId, confirmUsername: "ann" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const holder = await callerOf(await account("eraser", "Eraser", "member", ["eraseUserData"]));
    await expect(holder.users.erase({ id: annId, confirmUsername: "ann" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const root = await callerOf(rootId);
    await expect(root.users.erase({ id: annId, confirmUsername: "bob" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(root.users.erase({ id: rootId, confirmUsername: "root" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await q("SELECT id FROM users WHERE id = ?", annId)).toHaveLength(1);
  });

  it("is refused for the last active owner", async () => {
    // An owner by role alone (users.role member): the only owner the lock counts is the target.
    const byRole = await account("byrole", "Owner By Role", "member", [], "owner");
    const others = await q<{ id: number }>("SELECT id FROM users WHERE role = 'admin' AND id <> ? AND disabled_at IS NULL", rootId);
    await q("UPDATE users SET disabled_at = 1 WHERE id = ANY(?)", others.map((o) => o.id));
    try {
      await expect((await callerOf(byRole)).users.erase({ id: rootId, confirmUsername: "root" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/owner/i) });
      expect(await q("SELECT id FROM users WHERE id = ?", rootId)).toHaveLength(1);
    } finally {
      await q("UPDATE users SET disabled_at = NULL WHERE id = ANY(?)", others.map((o) => o.id));
    }
  });

  it("leaves no row pointing at the account or its connections, and Bob's rows as they were", async () => {
    const { USER_DATA, TABLES } = await import("./policy");
    const annConnections = (await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ?", annId)).map((r) => r.id);
    expect(annConnections.length).toBeGreaterThan(0);
    // Every person's table held a row of Ann's (else "nothing left" proves nothing).
    for (const [n, p] of Object.entries(USER_DATA)) if (p.kind === "user") expect.soft((await q(`SELECT 1 FROM "${n}" WHERE user_id = ?`, annId)).length, n).toBeGreaterThanOrEqual(1);
    const bobBefore = new Map<string, string>();
    for (const [n] of TABLES) bobBefore.set(n, JSON.stringify(await bobsRows(n)));

    const out = await (await callerOf(rootId)).users.erase({ id: annId, confirmUsername: "ANN" });
    expect(out).toMatchObject({ erased: `erased-user-${annId}`, connections: 1 });

    const left: string[] = [];
    for (const [n, t] of TABLES) {
      const cfg = getTableConfig(t);
      for (const c of cfg.columns) {
        const pointsAtUser = ["user_id", "created_by", "actor_user_id", "target_owner_user_id"].includes(c.name) || cfg.foreignKeys.some((f) => getTableName(f.reference().foreignTable) === "users" && f.reference().columns.some((x) => x.name === c.name));
        // The audit log keeps the id (pseudonymised rows): checked below.
        if (n === "audit_events") continue;
        if (pointsAtUser && (await q(`SELECT 1 FROM "${n}" WHERE "${c.name}" = ?`, annId)).length > 0) left.push(`${n}.${c.name}`);
        if (/connection_id$/.test(c.name) && (await q(`SELECT 1 FROM "${n}" WHERE "${c.name}" = ANY(?)`, annConnections)).length > 0) left.push(`${n}.${c.name}`);
      }
    }
    expect(left).toEqual([]);
    expect(await q("SELECT id FROM users WHERE id = ?", annId)).toEqual([]);
    // In a shared chat her words stay for the others, with no name.
    expect(await q("SELECT author_id FROM chat_messages WHERE body = ?", mark(annId))).toEqual([{ author_id: null }]);
    // Her analyses stay for everyone who sees the issue, nameless; the one still waiting stopped (no one pays for it now).
    expect(await q("SELECT issue_key, status, error_code, requested_by, connection_id FROM ai_analyses WHERE issue_key IN ('APP-2', 'APP-3') ORDER BY issue_key")).toEqual([
      { issue_key: "APP-2", status: "done", error_code: null, requested_by: null, connection_id: null },
      { issue_key: "APP-3", status: "cancelled", error_code: "requesterGone", requested_by: null, connection_id: null },
    ]);
    // Her plans stay for her teammates, nameless and without her session; Bob's keep his.
    expect(await q("SELECT author_id, plan_text, session_id, session_title, project, source_id FROM issue_work WHERE issue_key = 'APP-5' ORDER BY number")).toEqual([
      { author_id: null, plan_text: mark(annId), session_id: null, session_title: null, project: null, source_id: null },
      { author_id: bobId, plan_text: mark(bobId), session_id: `sess-${bobId}`, session_title: `title-${bobId}`, project: `proj-${bobId}`, source_id: `src-${bobId}` },
      { author_id: rootId, plan_text: mark(rootId), session_id: `sess-${rootId}`, session_title: `title-${rootId}`, project: `proj-${rootId}`, source_id: `src-${rootId}` },
    ]);
    // Questions she asked or answered, on anyone's row, keep their words without her id; the others' ids stay.
    const questionsOf = async (n: number) => JSON.parse((await q<{ questions: string }>("SELECT questions FROM issue_work WHERE issue_key = 'APP-5' AND number = ?", n))[0].questions) as unknown;
    expect(await questionsOf(1)).toEqual([{ ...question("a1", annId, bobId), askedBy: null }]);
    expect(await questionsOf(3)).toEqual([{ ...question("r1", rootId, annId), answeredBy: null }, question("r2", rootId, null)]);
    expect(await q("SELECT updated_by FROM issue_work_issues WHERE issue_key = 'APP-5'")).toEqual([{ updated_by: null }]);
    // Her questionnaire and her answer on Bob's stay for the others, without her id.
    expect(await q("SELECT author_id, definition FROM questionnaires WHERE remote_id = ?", `q-${annId}`)).toEqual([{ author_id: null, definition: JSON.stringify({ title: mark(annId) }) }]);
    expect(await q("SELECT answered_by FROM questionnaire_answers WHERE value = ?", mark(annId))).toEqual([{ answered_by: null }]);
    expect(await q("SELECT created_by FROM issue_work_tags WHERE tag = 'perf'")).toEqual([{ created_by: null }]);
    for (const [n] of TABLES) if (n !== "audit_events") expect.soft(JSON.stringify(await bobsRows(n)), n).toBe(bobBefore.get(n));
  });

  it("pseudonymises the audit rows by or about the person, and the chain still verifies", async () => {
    const { flushAudit, verifyAudit } = await import("../lib/audit");
    await flushAudit();
    const rows = await q<{ actor_user_id: number | null; actor_label: string; ip: string | null; before: string | null; after: string | null; pseudonymised_at: number | null; action: string }>(
      "SELECT actor_user_id, actor_label, ip, before, after, pseudonymised_at, action FROM audit_events WHERE actor_user_id = ? OR target_owner_user_id = ? ORDER BY id",
      annId,
      annId,
    );
    const theirs = rows.filter((r) => r.action !== "users.erase");
    expect(theirs.length).toBeGreaterThan(2);
    // Marked where it acted or a name of hers was replaced; a row left as it was keeps its hash check.
    for (const r of theirs.filter((x) => x.actor_user_id === annId || x.before?.includes("erased-user") || x.after?.includes("erased-user"))) expect.soft(r.pseudonymised_at).not.toBeNull();
    for (const r of theirs.filter((x) => x.actor_user_id === annId)) expect.soft([r.actor_label, r.ip]).toEqual([`erased-user-${annId}`, null]);
    // Nowhere in the log, whichever row named her (a team change names its member by username only).
    const text = JSON.stringify(await q("SELECT actor_label, before, after FROM audit_events"));
    expect(text).not.toMatch(/\\"ann\\"|"ann"|Ann Example|ann@example\.com/);
    expect(await q("SELECT 1 FROM audit_events WHERE actor_label = 'root'")).not.toHaveLength(0);
    const erase = rows.find((r) => r.action === "users.erase");
    expect(erase?.pseudonymised_at).toBeNull();
    expect(JSON.parse(erase!.after!)).toMatchObject({ erased: `erased-user-${annId}` });
    expect(await verifyAudit()).toMatchObject({ ok: true });
    // Bob's own events are untouched.
    expect(await q("SELECT actor_label FROM audit_events WHERE actor_user_id = ? AND pseudonymised_at IS NULL", bobId)).not.toHaveLength(0);
  });

  it("lets no other change through, even under the erasure's setting", async () => {
    const { getDb } = await import("../queries/connection");
    const { sql } = await import("drizzle-orm");
    const [{ id }] = await q<{ id: number }>("SELECT id FROM audit_events WHERE actor_user_id = ? LIMIT 1", bobId);
    const attempt = (set: string) =>
      getDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('inkledger.audit_pseudonymise', 'on', true)`);
        await tx.execute(sql.raw(`UPDATE audit_events SET ${set} WHERE id = ${id}`));
      });
    await expect(attempt("action = 'auth.signOut', pseudonymised_at = 1")).rejects.toThrow();
    await expect(attempt("hash = 'x', pseudonymised_at = 1")).rejects.toThrow();
    await expect(attempt("actor_label = 'x'")).rejects.toThrow();
    await expect(q("UPDATE audit_events SET actor_label = 'x', pseudonymised_at = 1 WHERE id = ?", id)).rejects.toThrow();
    await expect(q("DELETE FROM audit_events WHERE id = ?", id)).rejects.toThrow();
  });

  it("still finds an edited row that no erasure touched", async () => {
    const { verifyAudit } = await import("../lib/audit");
    const [{ id }] = await q<{ id: number }>("SELECT id FROM audit_events WHERE actor_user_id = ? AND pseudonymised_at IS NULL LIMIT 1", bobId);
    await q("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
    await q("UPDATE audit_events SET actor_label = 'mallory' WHERE id = ?", id);
    await q("ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only");
    expect(await verifyAudit()).toMatchObject({ ok: false, badId: id, reason: "hash" });
  });
});

/** Bob's rows of a table: his by user_id, or by a parent row of his. */
/** Shared tables (chats): a person's part is what they wrote or sent. */
const AUTHORED: Record<string, string> = { chat_messages: "author_id", chat_files: "uploader_id", ai_analyses: "requested_by", issue_work: "author_id", issue_work_issues: "updated_by", issue_work_tags: "created_by", questionnaires: "author_id", questionnaire_answers: "answered_by" };

async function bobsRows(n: string): Promise<Row[]> {
  const { USER_DATA } = await import("./policy");
  const p = USER_DATA[n];
  if (n === "users") return q("SELECT * FROM users WHERE id = ?", bobId);
  if (n in AUTHORED) return q(`SELECT * FROM "${n}" WHERE "${AUTHORED[n]}" = ? ORDER BY 1`, bobId);
  if (n === "connections" || p?.kind === "user") return q(`SELECT * FROM "${n}" WHERE user_id = ? ORDER BY 1`, bobId);
  if (p?.kind === "child") return q(`SELECT * FROM "${n}" WHERE "${p.via}" IN (SELECT id FROM "${p.parent}" WHERE user_id = ?) ORDER BY 1`, bobId);
  return q(`SELECT * FROM "${n}" ORDER BY 1`);
}

describe("the audit rows of a person", () => {
  const auditRow = (id: number) => one<{ before: string | null; after: string | null; pseudonymised_at: number | null }>("SELECT before, after, pseudonymised_at FROM audit_events WHERE id = ?", id);
  const rowOf = async (action: string, actor: number) => (await one<{ id: number }>("SELECT id FROM audit_events WHERE action = ? AND actor_user_id = ? ORDER BY id DESC LIMIT 1", action, actor)).id;

  it("are found by id and username, whatever the display name says", async () => {
    const { flushAudit } = await import("../lib/audit");
    const eve = await account("eve", "Eve Example", "member");
    await (await callerOf(eve)).auth.rename({ displayName: "username", username: "eve" });
    await (await callerOf(eve)).auth.rename({ displayName: "method", username: "eve" });
    await flushAudit();
    const events = JSON.parse((await unzip(await exportOf(await cookieOf(eve), eve))).get("audit_events.json")!) as unknown[];
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toMatch(/"bob"|"root"/);
  });

  it("are the only ones an erasure rewrites", async () => {
    const { record, flushAudit } = await import("../lib/audit");
    const req = new Request("http://localhost/");
    const carol = await account("carol", "Sam Doe", "member");
    const dave = await account("dave", "Sam Doe", "member");
    const github = await account("github", "password", "member");
    await record({ req, user: { id: dave, username: "dave", displayName: "Sam Doe" } }, "account.rename", { target: { type: "user", id: dave, ownerUserId: dave }, before: { username: "dave", displayName: "Sam Doe" }, after: { username: "dave", displayName: "Sam Doe" } });
    await record({ req, user: { id: bobId, username: "bob", displayName: "Bob Other" } }, "auth.signIn", { target: { type: "user", id: bobId, ownerUserId: bobId }, after: { method: "password", username: "bob" } });
    await record({ req, user: { id: bobId, username: "bob", displayName: "Bob Other" } }, "connections.add", { target: { type: "connection", id: 1, ownerUserId: bobId }, after: { type: "github" } });
    await flushAudit();
    const others = [await rowOf("account.rename", dave), await rowOf("auth.signIn", bobId), await rowOf("connections.add", bobId)];
    const kept = await Promise.all(others.map(auditRow));
    const root = await callerOf(rootId);
    await root.users.erase({ id: carol, confirmUsername: "carol" });
    await root.users.erase({ id: github, confirmUsername: "github" });
    expect(await Promise.all(others.map(auditRow))).toEqual(kept);
    expect(kept.every((r) => r.pseudonymised_at === null)).toBe(true);
  });
});

describe("what an export reads", () => {
  it("never reads the columns an export leaves out (file bytes)", async () => {
    const { getDb } = await import("../queries/connection");
    const { rowsOf } = await import("./exportData");
    const select = vi.spyOn(getDb(), "select");
    try {
      await rowsOf("idea_files", bobId);
      const fields = select.mock.calls.map((c) => c[0]).filter((f) => f !== undefined);
      expect(fields).toHaveLength(1);
      expect(Object.keys(fields[0] ?? {})).not.toContain("data");
      expect(Object.keys(fields[0] ?? {})).toContain("userId");
    } finally {
      select.mockRestore();
    }
  });
});

describe("erasing a renamed person", () => {
  it("leaves none of their former names in the audit log", async () => {
    const cid = await account("cidold", "Cid Old Name", "member");
    await (await callerOf(cid)).auth.rename({ username: "cidnew", displayName: "Cid New" });
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    expect(JSON.stringify(await q("SELECT before, after FROM audit_events"))).toContain("cidold");
    await (await callerOf(rootId)).users.erase({ id: cid, confirmUsername: "cidnew" });
    await flushAudit();
    expect(JSON.stringify(await q("SELECT actor_label, before, after FROM audit_events"))).not.toMatch(/cidold|Cid Old Name/i);
  });
});

describe("erasing someone whose plans a colleague brought together", () => {
  it("leaves the colleague's plan whole, and what it was made from", async () => {
    const [eve, max] = [await account("planner", "Planner Example", "member"), await account("merger", "Merger Other", "member")];
    const plan = async (by: number, number: number, revisionOf: string | null = null) =>
      (await one<{ id: string }>("INSERT INTO issue_work (tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, plan_text, revision_of, created_at, updated_at) VALUES ('jira', 'https://jira.example', 'APP-9-id', 'APP-9', 'plan', ?, ?, 'approved', ?, ?, 1, 1) RETURNING id", number, by, `plan ${number}`, revisionOf)).id;
    const [first, second] = [await plan(eve, 1), await plan(eve, 2)];
    const merged = await plan(max, 3);
    const revised = await plan(max, 4, first);
    for (const source of [first, second]) await q("INSERT INTO issue_work_merges (plan_id, source_id) VALUES (?, ?)", merged, source);
    const maxs = () => q("SELECT * FROM issue_work WHERE author_id = ? ORDER BY number", max);
    const links = () => q("SELECT * FROM issue_work_merges WHERE plan_id = ? ORDER BY source_id", merged);
    const before = [await maxs(), await links()];
    expect(before.map((rows) => rows.length)).toEqual([2, 2]);

    await (await callerOf(rootId)).users.erase({ id: eve, confirmUsername: "planner" });

    expect([await maxs(), await links()]).toEqual(before);
    expect(await q("SELECT revision_of FROM issue_work WHERE id = ?", revised)).toEqual([{ revision_of: first }]);
    // Hers are still there to be read beside it, with no name on them.
    expect(await q("SELECT id, author_id, plan_text FROM issue_work WHERE id = ANY(?) ORDER BY number", [first, second])).toEqual([
      { id: first, author_id: null, plan_text: "plan 1" },
      { id: second, author_id: null, plan_text: "plan 2" },
    ]);
  });
});
