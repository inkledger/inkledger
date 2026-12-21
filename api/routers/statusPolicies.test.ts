import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

// The tracker's statuses, as Settings lists them (estimates.listWorkStatuses): two, without a tracker.
vi.mock("./estimates", async (orig) => ({
  ...(await orig<typeof import("./estimates")>()),
  listWorkStatuses: vi.fn(async () => [
    { statusId: "3", name: "Fatto", category: "done", counts: false, byDefault: true },
    { statusId: "4", name: "In test", category: "doing", counts: true, byDefault: true },
  ]),
}));

/**
 * Status advance rules (contracts/statusPolicies.ts): everyone sets their own; a team's lead sets
 * the team's, only for the teams they lead; members read them; nobody touches another's own rules.
 */
describe("status policies", () => {
  type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
  const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
  const id: Record<string, number> = {};
  const conn: Record<string, number> = {};
  const team: Record<string, number> = {};
  const as: Record<string, Caller> = {};

  const callerOf = async (userId: number): Promise<Caller> => {
    const { appRouter } = await import("../router");
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [user] = await getDb().select().from(users).where(eq(users.id, userId));
    return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${userId}` });
  };

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    for (const name of ["lea", "max", "ned"]) {
      const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, ?, 'member', '[]', 1) RETURNING id", name, name);
      id[name] = u.id;
      const [c] = await q<{ id: number }>(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, status, created_at) VALUES (?, 'jira', 'https://x.atlassian.net', ?, '{}', 'x', 'ok', 1) RETURNING id",
        u.id,
        `r${u.id}`,
      );
      conn[name] = c.id;
    }
    for (const name of ["Alpha", "Beta"]) team[name] = (await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", name))[0].id;
    // Lea leads Alpha (the system role, held within it); Max is a member of Alpha; Ned of Beta.
    const [lead] = await q<{ id: number }>("SELECT id FROM roles WHERE key = 'team-lead'");
    await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, ?)", id.lea, lead.id, team.Alpha);
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'lead'), (?, ?, 'member'), (?, ?, 'member')", team.Alpha, id.lea, team.Alpha, id.max, team.Beta, id.ned);
    for (const name of ["lea", "max", "ned"]) as[name] = await callerOf(id[name]);
  });

  it("a lead sets their team's rule, which its members read and can't change; never another team's", async () => {
    const rule = await as.lea.statusPolicies.setTeam({ teamId: team.Alpha, connectionId: conn.lea, situation: "fixPushed", targetStatusId: "4" });
    expect(rule).toMatchObject({ scope: "team", teamId: team.Alpha, targetStatusName: "In test" });
    await expect(as.lea.statusPolicies.setTeam({ teamId: team.Beta, connectionId: conn.lea, situation: "fixPushed", targetStatusId: "4" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as.max.statusPolicies.setTeam({ teamId: team.Alpha, connectionId: conn.max, situation: "fixPushed", targetStatusId: "3" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as.max.statusPolicies.removeTeam({ id: rule!.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const max = await as.max.statusPolicies.list({ connectionId: conn.max });
    expect(max.teams).toEqual([{ teamId: team.Alpha, name: "Alpha", canEdit: false, rules: [expect.objectContaining({ situation: "fixPushed", targetStatusId: "4" })] }]);
    expect((await as.ned.statusPolicies.list({ connectionId: conn.ned })).teams).toEqual([{ teamId: team.Beta, name: "Beta", canEdit: false, rules: [] }]);
    const { rulesFor } = await import("../status/policies");
    expect(await rulesFor(id.max, { type: "jira", baseUrl: "https://x.atlassian.net" })).toEqual([expect.objectContaining({ scope: "team", teamName: "Alpha", targetStatusName: "In test" })]);
    // The lead who set it gone: the team keeps its rule, without their name.
    await q("DELETE FROM users WHERE id = ?", id.lea);
    expect(await q<{ updated_by: number | null }>("SELECT updated_by FROM status_policies WHERE team_id = ?", team.Alpha)).toEqual([{ updated_by: null }]);
  });

  it("one's own rule: set again replaces it, a status the tracker doesn't list is refused, nobody else removes it", async () => {
    await as.max.statusPolicies.setMine({ connectionId: conn.max, projectKey: "geoc", situation: "verified", targetStatusId: "4" });
    const again = await as.max.statusPolicies.setMine({ connectionId: conn.max, projectKey: "GEOC", situation: "verified", targetStatusId: "3", allowBackward: true });
    expect(again).toMatchObject({ projectKey: "GEOC", targetStatusName: "Fatto", allowBackward: true });
    expect((await as.max.statusPolicies.list({ connectionId: conn.max })).mine).toHaveLength(1);
    await expect(as.max.statusPolicies.setMine({ connectionId: conn.max, situation: "verified", targetStatusId: "99" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(as.ned.statusPolicies.setMine({ connectionId: conn.max, situation: "verified", targetStatusId: "3" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(as.ned.statusPolicies.removeMine({ id: again!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await as.max.statusPolicies.removeMine({ id: again!.id });
    expect((await as.max.statusPolicies.list({ connectionId: conn.max })).mine).toEqual([]);
  });

  it("reads the caller's rules and their teams', no one else's rows", async () => {
    await as.ned.statusPolicies.setMine({ connectionId: conn.ned, situation: "verified", targetStatusId: "3" });
    const { PGlite } = await import("@electric-sql/pglite");
    const sent = vi.spyOn(PGlite.prototype, "query");
    await as.max.statusPolicies.list({ connectionId: conn.max });
    const asked = sent.mock.calls.map((c) => c[0]).filter((s) => s.includes('from "status_policies"'));
    sent.mockRestore();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/"user_id" = .* or .*"team_id" (in|=)/);
  });
});
