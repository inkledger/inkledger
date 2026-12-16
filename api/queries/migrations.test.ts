import { describe, expect, it } from "vitest";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { guardMigrations, markProductionDb, productionDbOfAnotherProcess, readJournal, type RawQuery } from "./migrationGuard";
import { runDataMigrations } from "./dataMigrations";

const folder = path.resolve(process.cwd(), "drizzle");
const journal = readJournal(folder);
const dev = { production: false, allowProductionDb: false };

async function fresh() {
  const client = new PGlite({ extensions: { pg_trgm } });
  const query: RawQuery = (text, params) => client.query(text, params);
  return { client, query, up: () => migrate(drizzle(client), { migrationsFolder: folder }) };
}

describe("migration guard", () => {
  it("lets any process migrate a fresh database", async () => {
    const { query } = await fresh();
    await expect(guardMigrations(query, journal, dev)).resolves.toBeUndefined();
  });

  it("refuses to migrate a production database from a dev process", async () => {
    const { query, up } = await fresh();
    // A production database one migration behind this build.
    await up();
    await markProductionDb(query);
    await query("delete from drizzle.__drizzle_migrations where created_at = $1", [journal.at(-1)!.when]);
    await expect(guardMigrations(query, journal, dev)).rejects.toThrow(/production database/);
    await expect(guardMigrations(query, journal, { ...dev, allowProductionDb: true })).resolves.toBeUndefined();
    await expect(guardMigrations(query, journal, { ...dev, production: true })).resolves.toBeUndefined();
  });

  it("a production dump restored into another database isn't protected there", async () => {
    const { query, up } = await fresh();
    await up();
    await query("insert into server_settings (key, value, updated_at) values ($1, $2, $3)", [
      "db.owner",
      JSON.stringify({ role: "production", database: "inkledger" }),
      Date.now(),
    ]);
    await query("delete from drizzle.__drizzle_migrations where created_at = $1", [journal.at(-1)!.when]);
    await expect(guardMigrations(query, journal, dev)).resolves.toBeUndefined();
  });

  it("lets a dev process use an up-to-date production database (nothing to apply)", async () => {
    const { query, up } = await fresh();
    await up();
    await markProductionDb(query);
    await expect(guardMigrations(query, journal, dev)).resolves.toBeUndefined();
  });

  it("a dev process on an up-to-date production database is told it is one (no data step, no reseal)", async () => {
    const { query, up } = await fresh();
    await up();
    await markProductionDb(query);
    await expect(productionDbOfAnotherProcess(query, dev)).resolves.toBe(true);
    await expect(productionDbOfAnotherProcess(query, { ...dev, production: true })).resolves.toBe(false);
    await expect(productionDbOfAnotherProcess(query, { ...dev, allowProductionDb: true })).resolves.toBe(false);
    const other = await fresh();
    await other.up();
    await expect(productionDbOfAnotherProcess(other.query, dev)).resolves.toBe(false);
  });

  it("a mark it can't read (no permission, a timeout) refuses, never reads as unmarked", async () => {
    const { query, up } = await fresh();
    await up();
    await query("delete from drizzle.__drizzle_migrations where created_at = $1", [journal.at(-1)!.when]);
    const denied: RawQuery = async (text, params) => {
      if (text.includes("server_settings")) throw Object.assign(new Error("permission denied for table server_settings"), { code: "42501" });
      return query(text, params);
    };
    await expect(guardMigrations(denied, journal, dev)).rejects.toThrow(/permission denied/);
    await expect(productionDbOfAnotherProcess(denied, dev)).rejects.toThrow(/permission denied/);
  });

  it("refuses to start on a database newer than the build", async () => {
    const { query, up } = await fresh();
    await up();
    // The build's newest migration is older than the one applied: the database is ahead of it.
    const older = journal.map((e) => ({ ...e, when: e.when - 1 }));
    await expect(guardMigrations(query, older, { ...dev, production: true })).rejects.toThrow(/newer than this build/);
  });
});

describe("data migrations", () => {
  it("run once, in order, and are recorded", async () => {
    process.env.DATABASE_URL = ":memory:";
    const conn = await import("./connection");
    const db = await conn.resetDbForTests();
    const order: string[] = [];
    const steps = [
      { id: "a", run: async () => void order.push("a") },
      { id: "b", run: async () => void order.push("b") },
    ];
    expect(await runDataMigrations(db, steps)).toEqual(["a", "b"]);
    expect(await runDataMigrations(db, steps)).toEqual([]);
    expect(order).toEqual(["a", "b"]);
    // A new step later runs alone.
    expect(await runDataMigrations(db, [...steps, { id: "c", run: async () => void order.push("c") }])).toEqual(["c"]);
  });

  it("components kept: the next background sync is full, and only that changes", async () => {
    process.env.DATABASE_URL = ":memory:";
    const conn = await import("./connection");
    const db = await conn.resetDbForTests();
    const [u] = await conn.q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('c', 'C', 1) RETURNING id");
    await conn.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (?, 5, 7)", u.id);
    const { DATA_MIGRATIONS } = await import("./dataMigrations");
    const { needsFullSync } = await import("../syncScheduler");
    for (const id of ["issue-components-full-sync", "issue-components-resync"]) {
      await conn.q("UPDATE sync_state SET last_full_sync_at = 7 WHERE user_id = ?", u.id);
      await DATA_MIGRATIONS.find((s) => s.id === id)!.run(db);
      expect(await needsFullSync(u.id)).toBe(true);
      const [row] = await conn.q<{ last_sync_at: number | null }>("SELECT last_sync_at FROM sync_state WHERE user_id = ?", u.id);
      expect(Number(row.last_sync_at)).toBe(5);
    }
  });

  it("notes from before take the local day they were written; folders and dated notes are left alone", async () => {
    process.env.DATABASE_URL = ":memory:";
    const conn = await import("./connection");
    const db = await conn.resetDbForTests();
    const [u] = await conn.q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('n', 'N', 1) RETURNING id");
    // Late evening, local time: UTC would say the next day in zones behind it, the previous one ahead.
    const late = new Date(2026, 9, 28, 23, 30).getTime();
    const add = (id: string, kind: string, notedOn: string | null) =>
      conn.q("INSERT INTO markdown_notes (id, user_id, kind, title, noted_on, created_at, updated_at) VALUES (?, ?, ?, 't', ?, ?, ?)", id, u.id, kind, notedOn, late, late);
    await add("00000000-0000-4000-8000-000000000001", "note", null);
    await add("00000000-0000-4000-8000-000000000002", "folder", null);
    await add("00000000-0000-4000-8000-000000000003", "note", "2026-01-02");
    const { DATA_MIGRATIONS } = await import("./dataMigrations");
    const step = DATA_MIGRATIONS.find((s) => s.id === "note-noted-on")!;
    await step.run(db);
    await step.run(db);
    const rows = await conn.q<{ id: string; noted_on: string | null }>("SELECT id, noted_on FROM markdown_notes ORDER BY id");
    expect(rows.map((r) => r.noted_on)).toEqual(["2026-10-28", null, "2026-01-02"]);
  });

  it("a failing step stops the run and runs again next time", async () => {
    process.env.DATABASE_URL = ":memory:";
    const conn = await import("./connection");
    const db = await conn.resetDbForTests();
    let fail = true;
    const steps = [
      { id: "ok", run: async () => {} },
      {
        id: "flaky",
        run: async () => {
          if (fail) throw new Error("provider unreachable");
        },
      },
      { id: "after", run: async () => {} },
    ];
    await expect(runDataMigrations(db, steps)).rejects.toThrow(/"flaky" failed: provider unreachable/);
    fail = false;
    expect(await runDataMigrations(db, steps)).toEqual(["flaky", "after"]);
  });
});

describe("legacy Jira connections (0047)", () => {
  it("take the user's sync state onto their own streams, keep a stream already later, and become connections like any other", async () => {
    const { query, up } = await fresh();
    await up();
    const user = async (name: string) => ((await query("insert into users (username, display_name, created_at) values ($1, $1, 1) returning id", [name])).rows[0] as { id: number }).id;
    const jira = async (userId: number, legacy: number) =>
      ((await query("insert into connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, legacy, created_at) values ($1, 'jira', $3, 'a', '{}', 'x', $2, 1) returning id", [userId, legacy, `https://j${legacy}.example.com`])).rows[0] as { id: number }).id;
    const [ann, bob, cy] = [await user("ann"), await user("bob"), await user("cy")];
    const [annJira, annSecond, bobJira, cyJira] = [await jira(ann, 1), await jira(ann, 0), await jira(bob, 1), await jira(cy, 1)];
    await query("insert into sync_state (user_id, last_sync_at, last_full_sync_at, last_worklog_sync_at) values ($1, 300, 200, 100), ($2, 300, 200, 100)", [ann, bob]);
    // Bob's worklog stream already stands later, and his issue stream has its own record.
    await query("insert into connection_sync (connection_id, stream, checkpoint, last_ok_at, last_full_at) values ($1, 'worklogs', '150', 150, null), ($1, 'issues', null, 400, null)", [bobJira]);
    // 0047 again, and what came after it (the migrator runs only what is later than the last applied).
    for (const t of ["ai_scope_data_sources", "ai_data_sources", "ai_scope_repositories", "ai_repositories", "ai_org_key_users", "ai_usage_daily", "ai_analyses", "ai_org_keys", "ai_project_scopes", "ai_user_policies", "ai_user_settings"]) await query(`DROP TABLE "${t}" CASCADE`); // chat_messages.ai_run_id and ai_analyses.chat_* point at each other (0071)
    await query('DROP TABLE "job_leases"'); // 0082
    for (const t of ["device_login_flows", "sso_test_results", "rate_limits"]) await query(`DROP TABLE "${t}"`); // 0081
    await query('DROP TABLE "status_policies"'); // 0077
    for (const t of ["agent_activity_apps", "agent_activity_viewers", "agent_activity"]) await query(`DROP TABLE "${t}"`); // 0080
    await query('ALTER TABLE "settings" DROP COLUMN "agent_activity"'); // 0080
    await query('DROP TABLE "agent_tracking"'); // 0079
    await query('DROP TABLE "issue_work_removed"'); // 0076
    for (const t of ["issue_work", "issue_work_issues", "issue_work_tags"]) await query(`DROP TABLE "${t}"`); // 0073
    await query('DROP TABLE "agent_keys"'); // 0072
    await query('DROP TABLE "module_closure_claims"');
    await query('DROP TABLE "issue_closures"');
    await query('DROP FUNCTION "inkledger_issue_closed" CASCADE');
    await query('DROP TABLE "audit_events"');
    await query('DROP FUNCTION "inkledger_audit_append_only" CASCADE');
    for (const t of ["sso_states", "scim_tokens", "user_identities", "identity_providers"]) await query(`DROP TABLE "${t}"`);
    for (const c of ["auth_source", "break_glass", "external_id", "scim_managed", "scim_user_name"]) await query(`ALTER TABLE "users" DROP COLUMN "${c}"`);
    for (const t of ["module_offers", "module_licences", "role_assignments", "team_members", "teams"]) await query(`DROP TABLE "${t}"`);
    await query('ALTER TABLE "users" DROP COLUMN "role_id"');
    await query('DROP TABLE "roles"');
    for (const c of ["theme_variant", "theme_contrast"]) await query(`ALTER TABLE "settings" DROP COLUMN "${c}"`);
    await query('ALTER TABLE "notifications" DROP COLUMN "read_at"');
    for (const t of ["chat_reactions", "chat_files", "chat_messages", "chat_members", "chat_threads"]) await query(`DROP TABLE "${t}"`);
    for (const t of ["feedback_comments", "feedback"]) await query(`DROP TABLE "${t}"`);
    for (const t of ["project_status_areas", "project_issues", "followed_projects"]) await query(`DROP TABLE "${t}" CASCADE`);
    for (const c of ["followed", "followed_at"]) await query(`ALTER TABLE "issues" DROP COLUMN "${c}"`);
    await query("delete from drizzle.__drizzle_migrations where created_at >= $1", [journal.find(e => e.tag === "0047_legacy_connections")!.when]);
    await up();
    const streams = await query("select connection_id, stream, checkpoint, last_ok_at, last_full_at from connection_sync order by connection_id, stream");
    expect(streams.rows).toEqual([
      { connection_id: annJira, stream: "issues", checkpoint: null, last_ok_at: 300, last_full_at: 200 },
      { connection_id: annJira, stream: "worklogs", checkpoint: "100", last_ok_at: 100, last_full_at: null },
      { connection_id: bobJira, stream: "issues", checkpoint: null, last_ok_at: 400, last_full_at: 200 },
      { connection_id: bobJira, stream: "worklogs", checkpoint: "150", last_ok_at: 150, last_full_at: null },
    ]);
    // Cy never synced: nothing to carry, his first sync stays one. Ann's second connection was never legacy.
    expect(streams.rows.some(r => [annSecond, cyJira].includes((r as { connection_id: number }).connection_id))).toBe(false);
    expect((await query("select count(*)::int as n from connections where legacy = 1")).rows).toEqual([{ n: 0 }]);
  });
});

describe("migrations over a draft of 0010", () => {
  it("a database that took the draft 0010 (claimed_at only) still migrates to the end", async () => {
    const { query, up } = await fresh();
    await up();
    // As a dev database left by the draft: the column there, the lease table and the final 0010 not.
    const w10 = journal.find(e => e.tag === "0010_write_claims")!.when;
    for (const t of ["ai_scope_data_sources", "ai_data_sources", "ai_scope_repositories", "ai_repositories", "ai_org_key_users", "ai_usage_daily", "ai_analyses", "ai_org_keys", "ai_project_scopes", "ai_user_policies", "ai_user_settings"]) await query(`DROP TABLE "${t}" CASCADE`); // chat_messages.ai_run_id and ai_analyses.chat_* point at each other (0071)
    await query('DROP TABLE "job_leases"'); // 0082
    for (const t of ["device_login_flows", "sso_test_results", "rate_limits"]) await query(`DROP TABLE "${t}"`); // 0081
    await query('DROP TABLE "status_policies"'); // 0077
    for (const t of ["agent_activity_apps", "agent_activity_viewers", "agent_activity"]) await query(`DROP TABLE "${t}"`); // 0080
    await query('ALTER TABLE "settings" DROP COLUMN "agent_activity"'); // 0080
    await query('DROP TABLE "agent_tracking"'); // 0079
    await query('DROP TABLE "issue_work_removed"'); // 0076
    for (const t of ["issue_work", "issue_work_issues", "issue_work_tags"]) await query(`DROP TABLE "${t}"`); // 0073
    await query('DROP TABLE "agent_keys"'); // 0072
    await query('DROP TABLE "timer_shares"');
    await query('DROP TABLE "timer_runs"');
    await query('DROP TABLE "work_day_overrides"');
    await query('DROP TABLE "desks"');
    await query('ALTER TABLE "users" DROP COLUMN "module_grants"');
    for (const t of ["descriptors", "discovery", "drafts", "flow_aggregates", "flow_events", "flow_feedback", "flow_imports", "flow_settings", "imports", "operations", "planner_feedback", "prepared", "presentations", "revisions"]) await query(`DROP TABLE "workspace_${t}" CASCADE`);
    await query('DROP TABLE "mail_copy_reads"');
    await query('DROP TABLE "mail_copies"');
    for (const c of ["gone_at", "checked_at", "copy_error"]) await query(`ALTER TABLE "mails" DROP COLUMN "${c}"`);
    await query('ALTER TABLE "settings" DROP CONSTRAINT "settings_mail_copies"');
    await query('ALTER TABLE "settings" DROP COLUMN "mail_copies"');
    await query('ALTER TABLE "settings" DROP COLUMN "mail_copies_consent_at"');
    await query('ALTER TABLE "settings" DROP CONSTRAINT "settings_share_link_minutes"');
    await query('ALTER TABLE "settings" DROP COLUMN "share_link_minutes"');
    await query('ALTER TABLE "settings" DROP COLUMN "share_link_generation"');
    await query('DROP TABLE "container_paths"');
    await query('ALTER TABLE "settings" DROP CONSTRAINT "settings_agent_command"');
    await query('ALTER TABLE "settings" DROP COLUMN "agent_command"');
    for (const c of ["theme_variant", "theme_contrast"]) await query(`ALTER TABLE "settings" DROP COLUMN "${c}"`);
    for (const t of ["chat_reactions", "chat_files", "chat_messages", "chat_members", "chat_threads"]) await query(`DROP TABLE "${t}"`);
    for (const t of ["feedback_comments", "feedback"]) await query(`DROP TABLE "${t}"`);
    for (const t of ["project_status_areas", "project_issues", "followed_projects"]) await query(`DROP TABLE "${t}" CASCADE`);
    for (const c of ["followed", "followed_at"]) await query(`ALTER TABLE "issues" DROP COLUMN "${c}"`);
    await query('DROP TABLE "idea_files"');
    await query('DROP TABLE "ideas"');
    await query('DROP TABLE "decisions"');
    await query('DROP TABLE "module_closure_claims"');
    await query('DROP TABLE "issue_closures"');
    await query('DROP FUNCTION "inkledger_issue_closed" CASCADE');
    await query('DROP TABLE "audit_events"');
    await query('DROP FUNCTION "inkledger_audit_append_only" CASCADE');
    for (const t of ["sso_states", "scim_tokens", "user_identities", "identity_providers"]) await query(`DROP TABLE "${t}"`);
    for (const c of ["auth_source", "break_glass", "external_id", "scim_managed", "scim_user_name"]) await query(`ALTER TABLE "users" DROP COLUMN "${c}"`);
    for (const t of ["module_offers", "module_licences", "role_assignments", "team_members", "teams"]) await query(`DROP TABLE "${t}"`);
    await query('ALTER TABLE "users" DROP COLUMN "role_id"');
    await query('DROP TABLE "roles"');
    await query('DROP TABLE "write_leases"');
    await query('ALTER TABLE "module_storage" DROP COLUMN "revision"');
    await query('DROP TABLE "egress_hosts"');
    await query('DROP TABLE "mail_addin_keys"');
    await query('DROP TABLE "mail_accounts"');
    await query('DROP TABLE "mail_links"');
    await query('ALTER TABLE "pinboard_notes" DROP COLUMN "mail_id"');
    await query('ALTER TABLE "todos" DROP COLUMN "mail_id"');
    await query('DROP TABLE "mails"');
    await query('DROP TABLE "markdown_note_versions"');
    await query('DROP TABLE "markdown_notes"');
    await query('DROP TABLE "planned_entries"');
    await query('DROP FUNCTION "inkledger_planned_entries_issue_key" CASCADE');
    for (const f of ["inkledger_issue_estimates", "inkledger_worklog_estimates", "inkledger_todo_estimates", "inkledger_user_estimates", "inkledger_raise_estimate_revision"]) await query(`DROP FUNCTION "${f}" CASCADE`);
    for (const t of ["estimate_revisions", "issue_history_reads", "issue_status_changes", "status_snapshots", "work_statuses"]) await query(`DROP TABLE "${t}"`);
    await query('ALTER TABLE "issues" DROP COLUMN "status_id"');
    await query('ALTER TABLE "notifications" DROP COLUMN "read_at"');
    await query("delete from drizzle.__drizzle_migrations where created_at >= $1", [w10]);
    await query("insert into drizzle.__drizzle_migrations (hash, created_at) values ('draft', $1)", [w10 - 1]);
    await expect(up()).resolves.toBeUndefined();
    const t = await query("select to_regclass('write_leases') as t");
    expect((t.rows[0] as { t: string | null }).t).toBe("write_leases");
  });
});
