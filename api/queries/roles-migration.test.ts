import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { readJournal } from "./migrationGuard";

/**
 * 0052_roles_teams on a server that already has people: access stays what it was.
 * Admins become owners (users.role stays "admin" for older builds), members keep their
 * JSON grants as they were, except manageBackups, which maps to runBackups only (nobody
 * gains a restore or a download), and manageServer, which keeps the audit log's retention
 * it covered (now manageRetention).
 */

const folder = path.resolve(process.cwd(), "drizzle");

/** The migrations folder as it was before `tag` (the same files, the journal cut there). */
function before(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-before-"));
  fs.mkdirSync(path.join(dir, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const cut = journal.entries.findIndex((e) => e.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const entries = journal.entries.slice(0, cut);
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const e of entries) fs.copyFileSync(path.join(folder, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  return dir;
}

describe("0052 keeps every server's access as it was", () => {
  it("admins become owners, grants stay, manageBackups runs backups only", async () => {
    expect(readJournal(folder).some((e) => e.tag === "0052_roles_teams")).toBe(true);
    const client = new PGlite({ extensions: { pg_trgm } });
    await migrate(drizzle(client), { migrationsFolder: before("0052_roles_teams") });
    const people: [string, string, string][] = [
      ["root", "admin", "[]"],
      ["boss", "admin", '["manageUsers"]'],
      ["plain", "member", "[]"],
      ["lead", "member", '["viewTeamTime"]'],
      ["ops", "member", '["manageBackups","manageServer"]'],
      ["mixed", "member", '["manageUsers","manageStore","manageBackups","viewTeamTime","useModules","viewAudit","exportAudit"]'],
    ];
    for (const [name, role, permissions] of people) {
      await client.query("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ($1, $1, $2, $3, 1)", [name, role, permissions]);
    }
    await migrate(drizzle(client), { migrationsFolder: folder });
    const rows = (
      await client.query<{ username: string; role: string; role_key: string | null; permissions: string }>(
        "SELECT u.username, u.role, r.key AS role_key, u.permissions FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.id",
      )
    ).rows.map((r) => ({ ...r, permissions: (JSON.parse(r.permissions) as string[]).sort() }));
    expect(rows).toEqual([
      { username: "root", role: "admin", role_key: "owner", permissions: [] },
      { username: "boss", role: "admin", role_key: "owner", permissions: ["manageUsers"] },
      { username: "plain", role: "member", role_key: null, permissions: [] },
      { username: "lead", role: "member", role_key: null, permissions: ["viewTeamTime"] },
      { username: "ops", role: "member", role_key: null, permissions: ["manageRetention", "manageServer", "runBackups"] },
      { username: "mixed", role: "member", role_key: null, permissions: ["exportAudit", "manageStore", "manageUsers", "runBackups", "useModules", "viewAudit", "viewTeamTime"] },
    ]);
    // The system roles, seeded once, read-only.
    const roles = (await client.query<{ key: string; scope: string; system: number }>("SELECT key, scope, system FROM roles ORDER BY id")).rows;
    expect(roles).toEqual([
      { key: "owner", scope: "server", system: 1 },
      { key: "it-admin", scope: "server", system: 1 },
      { key: "team-lead", scope: "team", system: 1 },
      { key: "auditor", scope: "server", system: 1 },
      { key: "member", scope: "server", system: 1 },
    ]);
    // 0056: buying or requesting modules goes to owners and IT admins, never to members.
    const acquire = (await client.query<{ key: string; permissions: string }>("SELECT key, permissions FROM roles ORDER BY id")).rows
      .filter((r) => (JSON.parse(r.permissions) as string[]).includes("acquireModules"))
      .map((r) => r.key);
    expect(acquire).toEqual(["owner", "it-admin"]);
    // 0059: reading and managing everyone's feedback, owners and IT admins; members keep only their own.
    const feedback = (await client.query<{ key: string; permissions: string }>("SELECT key, permissions FROM roles ORDER BY id")).rows
      .filter((r) => ["readFeedback", "manageFeedback"].every((p) => (JSON.parse(r.permissions) as string[]).includes(p)))
      .map((r) => r.key);
    expect(feedback).toEqual(["owner", "it-admin"]);
    // 0065: other people's issues on the Board (oversight) go to team leads and auditors, never to members.
    const oversight = (await client.query<{ key: string; permissions: string }>("SELECT key, permissions FROM roles ORDER BY id")).rows
      .filter((r) => (JSON.parse(r.permissions) as string[]).includes("viewOthersIssues"))
      .map((r) => r.key);
    expect(oversight).toEqual(["team-lead", "auditor"]);
    // 0077: team status rules go to team leads (owners hold every permission by themselves).
    const policies77 = (await client.query<{ key: string; permissions: string }>("SELECT key, permissions FROM roles ORDER BY id")).rows
      .filter((r) => (JSON.parse(r.permissions) as string[]).includes("manageTeamPolicies"))
      .map((r) => r.key);
    expect(policies77).toEqual(["team-lead"]);
    // 0066: the AI features go to owners and IT admins with their policies seeded; members (and anyone before) don't get them.
    const ai = (await client.query<{ key: string; permissions: string }>("SELECT key, permissions FROM roles ORDER BY id")).rows
      .filter((r) => (JSON.parse(r.permissions) as string[]).includes("useAi"))
      .map((r) => r.key);
    expect(ai).toEqual(["owner", "it-admin"]);
    expect(rows.every((r) => !r.permissions.includes("useAi"))).toBe(true);
    const policies = (await client.query<{ key: string; modes: string; features: string; planning_trigger: string; user_id: number | null }>("SELECT r.key, p.modes, p.features, p.planning_trigger, p.user_id FROM ai_user_policies p JOIN roles r ON r.id = p.role_id ORDER BY r.id")).rows;
    const local = { allowed: true, modes: ["localModel"] };
    const off = { allowed: false, modes: [] };
    // 0067 (D2): issue planning by hand, with their own Claude Code on their desktop.
    const desktop = { allowed: true, modes: ["localClaude"] };
    expect(policies.map((p) => ({ ...p, modes: JSON.parse(p.modes) as unknown, features: JSON.parse(p.features) as unknown }))).toEqual(
      ["owner", "it-admin"].map((key) => ({ key, modes: ["localModel", "localClaude"], features: { tidy: local, summary: local, idea: local, planner: local, deskChat: local, planning: desktop, chatAgent: off }, planning_trigger: "manual", user_id: null })),
    );
    expect((await client.query("SELECT 1 FROM ai_user_policies WHERE user_id IS NOT NULL")).rows).toEqual([]);
    await client.close();
  });
});

describe("0067 seeds issue planning only where no administrator has chosen", () => {
  it("the owners' row as 0066 left it gains planning on the desktop; an IT admins' row an administrator edited stays as it was", async () => {
    const client = new PGlite({ extensions: { pg_trgm } });
    await migrate(drizzle(client), { migrationsFolder: before("0067_ai_planning") });
    await client.query("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('root', 'root', 'admin', '[]', 1)");
    const edited = JSON.stringify({ tidy: { allowed: false, modes: [] }, summary: { allowed: false, modes: [] }, idea: { allowed: false, modes: [] }, planner: { allowed: false, modes: [] }, deskChat: { allowed: false, modes: [] }, planning: { allowed: false, modes: [] }, chatAgent: { allowed: false, modes: [] } });
    await client.query("UPDATE ai_user_policies SET modes = '[]', features = $1, updated_by = (SELECT id FROM users WHERE username = 'root') WHERE role_id = (SELECT id FROM roles WHERE key = 'it-admin')", [edited]);
    await migrate(drizzle(client), { migrationsFolder: folder });
    const rows = (await client.query<{ key: string; modes: string; features: string }>("SELECT r.key, p.modes, p.features FROM ai_user_policies p JOIN roles r ON r.id = p.role_id ORDER BY r.id")).rows;
    const owner = rows.find((r) => r.key === "owner");
    const itAdmin = rows.find((r) => r.key === "it-admin");
    expect(JSON.parse(owner?.modes ?? "")).toEqual(["localModel", "localClaude"]);
    expect((JSON.parse(owner?.features ?? "{}") as Record<string, unknown>).planning).toEqual({ allowed: true, modes: ["localClaude"] });
    expect(itAdmin?.modes).toBe("[]");
    expect(JSON.parse(itAdmin?.features ?? "")).toEqual(JSON.parse(edited));
    await client.close();
  });
});
