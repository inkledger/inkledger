import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

/**
 * The team report (viewTeamTime): everyone's logged hours over a range,
 * against each one's own target, and how fresh each one's time is. Ann may
 * see it, Bob may not; Cy and Dee only have time; Eve is turned off.
 */
describe("team report", () => {
  type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
  const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
  let ann: Caller;
  let bob: Caller;
  let bobJira: number;
  let admin: Caller;
  const id: Record<string, number> = {};
  const HOUR = 3600;
  /** Local midnight of a day in the week of Monday 5 October 2026. */
  const at = (day: number, hour = 0) => new Date(2026, 9, day, hour).getTime();
  const week = { from: "2026-10-05", to: "2026-10-11" };

  const callerOf = async (userId: number): Promise<Caller> => {
    const { appRouter } = await import("../router");
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [user] = await getDb().select().from(users).where(eq(users.id, userId));
    return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${userId}` });
  };
  const account = async (name: string, role = "member", permissions = "[]", disabled = false) => {
    const [u] = await q<{ id: number }>(
      "INSERT INTO users (username, display_name, role, permissions, disabled_at, created_at) VALUES (?, ?, ?, ?, ?, 1) RETURNING id",
      name,
      name[0].toUpperCase() + name.slice(1),
      role,
      permissions,
      disabled ? 1 : null,
    );
    id[name] = u.id;
    return u.id;
  };
  const connection = async (userId: number, type: string, opts: { status?: string } = {}) => {
    const [c] = await q<{ id: number }>(
      "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, status, created_at) VALUES (?, ?, ?, ?, ?, 'x', ?, 1) RETURNING id",
      userId,
      type,
      type === "jira" ? "https://x.atlassian.net" : "https://github.com",
      `r${userId}`,
      type === "jira" ? JSON.stringify({ deployment: "cloud", authType: "basic", username: "x@x.it" }) : "{}",
      opts.status ?? "ok",
    );
    return c.id;
  };
  const worklog = async (userId: number, conn: number, started: number, seconds: number, remoteId = `w${Math.random()}`) =>
    q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, synced_at) VALUES (?, ?, 'APP-1', ?, ?, ?, 1)", userId, conn, remoteId, seconds, started);

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    await account("ann", "member", '["viewTeamTime"]');
    await account("bob", "member", '["manageUsers"]');
    await account("root", "admin");
    await account("cy");
    await account("dee");
    await account("eve", "member", "[]", true);
    const now = Date.now();
    // Ann: Jira read just now; 6h on Monday, 2h on Tuesday, one still queued.
    const annJira = await connection(id.ann, "jira");
    await q("INSERT INTO connection_sync (connection_id, stream, last_ok_at) VALUES (?, 'worklogs', ?)", annJira, now - 60_000);
    await worklog(id.ann, annJira, at(5, 9), 6 * HOUR);
    await worklog(id.ann, annJira, at(6, 9), 1 * HOUR);
    await worklog(id.ann, annJira, at(6, 14), 1 * HOUR, "pending-1");
    // Outside the range: never counted.
    await worklog(id.ann, annJira, at(12, 9), 5 * HOUR);
    // Cy: Jira read two days ago; 10h on Monday; on vacation all Wednesday.
    const cyJira = await connection(id.cy, "jira");
    await q("INSERT INTO connection_sync (connection_id, stream, last_ok_at) VALUES (?, 'worklogs', ?)", cyJira, now - 2 * 24 * 3600_000);
    await worklog(id.cy, cyJira, at(5, 8), 10 * HOUR);
    await q("INSERT INTO planned_entries (user_id, kind, starts_at, ends_at, note, created_at, updated_at) VALUES (?, 'vacation', ?, ?, 'beach', 1, 1)", id.cy, at(7), at(8));
    await q("INSERT INTO planned_entries (user_id, kind, starts_at, ends_at, note, created_at, updated_at) VALUES (?, 'travel', ?, ?, 'client', 1, 1)", id.cy, at(5, 14), at(5, 16));
    // Dee: GitHub only (time kept here); a Jira that refuses its credentials makes it "reconnect" below.
    const deeGithub = await connection(id.dee, "github");
    await worklog(id.dee, deeGithub, at(9, 10), 3 * HOUR);
    // Bob: a Jira connection never read.
    bobJira = await connection(id.bob, "jira");
    // Eve is off: her time is not on the report.
    const eveJira = await connection(id.eve, "jira");
    await worklog(id.eve, eveJira, at(5, 9), 8 * HOUR);
    ann = await callerOf(id.ann);
    bob = await callerOf(id.bob);
    admin = await callerOf(id.root);
  });

  it("only whoever holds viewTeamTime (or an admin) may read it", async () => {
    await expect(bob.team.overview(week)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(bob.team.day({ userId: id.cy, day: "2026-10-05" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(ann.team.overview(week)).resolves.toBeTruthy();
    await expect(admin.team.overview(week)).resolves.toBeTruthy();
  });

  it("every active account, most hours first, with its days and target", async () => {
    const r = await ann.team.overview(week);
    // Ties (no time) by name.
    expect(r.people.map((p) => p.displayName)).toEqual(["Cy", "Ann", "Dee", "Bob", "Root"]);
    const byName = new Map(r.people.map((p) => [p.displayName, p]));
    expect(byName.has("Eve")).toBe(false);
    const annRow = byName.get("Ann");
    // A queued worklog was logged all the same.
    expect(annRow?.loggedSeconds).toBe(8 * HOUR);
    expect(annRow?.days).toHaveLength(7);
    expect(annRow?.days.slice(0, 2).map((d) => d.loggedSeconds)).toEqual([6 * HOUR, 2 * HOUR]);
    // Default schedule: Mon–Fri, 8h; the weekend expects nothing.
    expect(annRow?.targetSeconds).toBe(40 * HOUR);
    expect(annRow?.days[5].targetSeconds).toBe(0);
    expect(annRow?.coverage).toBeCloseTo(0.2);
    // Vacation lowers the target; travel doesn't.
    const cyRow = byName.get("Cy");
    expect(cyRow?.targetSeconds).toBe(32 * HOUR);
    expect(cyRow?.days[2].targetSeconds).toBe(0);
    expect(r.loggedSeconds).toBe(8 * HOUR + 10 * HOUR + 3 * HOUR);
  });

  it("says how fresh each account's time is", async () => {
    const r = await ann.team.overview(week);
    const state = (name: string) => r.people.find((p) => p.displayName === name)?.freshness.state;
    expect(state("Ann")).toBe("ok");
    expect(state("Cy")).toBe("stale");
    expect(state("Dee")).toBe("local");
    expect(state("Bob")).toBe("never");
    expect(state("Root")).toBe("local");
    await connection(id.dee, "jira", { status: "auth_failed" });
    const after = await ann.team.overview(week);
    expect(after.people.find((p) => p.displayName === "Dee")?.freshness.state).toBe("reconnect");
    await q("INSERT INTO connection_sync (connection_id, stream, last_ok_at) VALUES (?, 'worklogs', ?)", bobJira, Date.now());
    const read = await ann.team.overview(week);
    expect(read.people.find((p) => p.displayName === "Bob")?.freshness.state).toBe("ok");
  });

  it("refuses a range longer than a report's", async () => {
    await expect(ann.team.overview({ from: "2024-01-01", to: "2026-01-01" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.team.overview({ from: "2026-10-11", to: "2026-10-05" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("one account's day: its worklogs, its vacation bare, its schedule", async () => {
    const mon = await ann.team.day({ userId: id.cy, day: "2026-10-05" });
    expect(mon.entries).toHaveLength(1);
    expect(mon.entries[0]).toMatchObject({ issueKey: "APP-1", seconds: 10 * HOUR });
    // Travel is nobody else's business.
    expect(mon.away).toEqual([]);
    expect(mon.schedule).toHaveLength(7);
    const wed = await ann.team.day({ userId: id.cy, day: "2026-10-07" });
    expect(wed.away).toHaveLength(1);
    expect(Object.keys(wed.away[0]).sort()).toEqual(["endsAt", "startsAt"]);
  });

  it("a day still to come is nobody's shortfall; vacation shows as time away", async () => {
    const key = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const today = new Date();
    const range = { from: key(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 2)), to: key(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 4)) };
    const r = await ann.team.overview(range);
    expect(r.elapsedDays).toBe(3);
    for (const p of r.people) {
      expect(p.days).toHaveLength(7);
      expect(p.targetSeconds).toBe(p.days.slice(0, 3).reduce((a, d) => a + d.targetSeconds, 0));
    }
    const wed = (await ann.team.overview(week)).people.find((p) => p.displayName === "Cy")?.days[2];
    expect(wed).toMatchObject({ targetSeconds: 0, absentSeconds: 8 * HOUR });
  });

  it("compared with the range of equal length just before", async () => {
    const r = await ann.team.overview({ from: "2026-10-12", to: "2026-10-18", compare: true });
    const annRow = r.people.find((p) => p.displayName === "Ann");
    expect(annRow?.loggedSeconds).toBe(5 * HOUR);
    expect(annRow?.previous).toEqual({ loggedSeconds: 8 * HOUR, targetSeconds: 40 * HOUR, coverage: 0.2 });
    expect(r.previous?.loggedSeconds).toBe(8 * HOUR + 10 * HOUR + 3 * HOUR);
    expect((await ann.team.overview(week)).previous).toBeNull();
  });

  it("one account's period: its projects and issues, most hours first", async () => {
    await expect(bob.team.person({ userId: id.ann, ...week })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(ann.team.person({ userId: id.eve, ...week })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [conn] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? AND type = 'jira'", id.ann);
    await worklog(id.ann, conn.id, at(7, 9), 1 * HOUR);
    await q("UPDATE worklogs SET issue_key = 'WEB-9' WHERE user_id = ? AND started = ?", id.ann, at(7, 9));
    const r = await ann.team.person({ userId: id.ann, ...week });
    expect(r.issues.map((i) => [i.key, i.seconds])).toEqual([["APP-1", 8 * HOUR], ["WEB-9", 1 * HOUR]]);
    expect(r.projects.map((p) => [p.key, p.seconds])).toEqual([["APP", 8 * HOUR], ["WEB", 1 * HOUR]]);
  });

  it("a day's own hours count: its target and the schedule its day shows", async () => {
    const short = { enabled: true, start: "09:00", end: "14:00", breaks: [{ start: "12:00", end: "13:00" }] };
    await q("INSERT INTO work_day_overrides (user_id, day, work_day, created_at) VALUES (?, '2026-10-06', ?, 1)", id.ann, JSON.stringify(short));
    try {
      const annRow = (await ann.team.overview(week)).people.find((p) => p.displayName === "Ann");
      expect(annRow?.days[1].targetSeconds).toBe(4 * HOUR);
      expect(annRow?.targetSeconds).toBe(36 * HOUR);
      const tue = await ann.team.day({ userId: id.ann, day: "2026-10-06" });
      expect(tue.schedule[1]).toEqual(short);
    } finally {
      await q("DELETE FROM work_day_overrides");
    }
  });

  it("no day for an account turned off or missing", async () => {
    await expect(ann.team.day({ userId: id.eve, day: "2026-10-05" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ann.team.day({ userId: 99_999, day: "2026-10-05" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
it("a team lead sees only its teams' people, read only; an IT admin none", async () => {
    await account("lea");
    await account("ita");
    const [itAdmin] = await q<{ id: number }>("SELECT id FROM roles WHERE key = 'it-admin'");
    await q("UPDATE users SET role_id = ? WHERE id = ?", itAdmin.id, id.ita);
    const team = await admin.teams.create({ name: "Apps" });
    await admin.teams.setMember({ teamId: team.id, userId: id.cy, role: "member" });
    await admin.teams.setMember({ teamId: team.id, userId: id.lea, role: "lead" });
    const lea = await callerOf(id.lea);
    const r = await lea.team.overview(week);
    expect(r.people.map((p) => p.displayName).sort()).toEqual(["Cy", "Lea"]);
    expect(r.loggedSeconds).toBe(10 * HOUR);
    await expect(lea.team.day({ userId: id.cy, day: "2026-10-05" })).resolves.toMatchObject({ entries: [expect.objectContaining({ seconds: 10 * HOUR })] });
    // Anyone outside its teams is as good as not there.
    await expect(lea.team.day({ userId: id.ann, day: "2026-10-05" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(lea.team.person({ userId: id.ann, ...week })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Nothing else opens with it: no accounts, no teams to manage.
    await expect(lea.users.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(lea.teams.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Its place as lead taken away, the team's time goes with it.
    await admin.teams.setMember({ teamId: team.id, userId: id.lea, role: "member" });
    await expect(lea.team.overview(week)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // An IT admin runs the server, never reads anyone's time.
    const ita = await callerOf(id.ita);
    await expect(ita.team.overview(week)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(ita.team.day({ userId: id.cy, day: "2026-10-05" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a comparison reads the schedules once and the hours added up by day, a day being the server's local one", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const conn = await connection(id.dee, "gitea");
    // The day the clocks go back: from its first half hour to its last.
    for (const [day, hour, minute] of [[24, 23, 30], [25, 0, 30], [25, 9, 0], [25, 23, 30], [26, 0, 0]]) await worklog(id.dee, conn, new Date(2026, 9, day, hour, minute).getTime(), 600);
    for (let i = 0; i < 30; i++) await worklog(id.dee, conn, at(20, 9) + i * 60_000, 60);
    // Everyone's first schedule is written the first time it is asked for.
    await ann.team.overview({ from: "2026-10-19", to: "2026-10-25" });
    const sent = vi.spyOn(PGlite.prototype, "query");
    try {
      const r = await ann.team.overview({ from: "2026-10-19", to: "2026-10-25", compare: true });
      expect(r.people.find((p) => p.userId === id.dee)?.days.map((d) => d.loggedSeconds)).toEqual([0, 1800, 0, 0, 0, 600, 1800]);
      const reads = (table: string) => sent.mock.calls.flatMap(([text], i) => (text.includes(`from "${table}"`) ? [sent.mock.results[i].value as Promise<{ rows: unknown[] }>] : []));
      expect([reads("work_schedules").length, reads("work_day_overrides").length]).toEqual([1, 1]);
      const [now] = await Promise.all(reads("worklogs"));
      expect(now.rows.length).toBeLessThan(10);
    } finally {
      sent.mockRestore();
    }
  });

  it("a team with a lead is removed only by who may take its lead out: managing teams removes the others", async () => {
    await account("tess", "member", '["manageTeams"]');
    const tess = await callerOf(id.tess);
    const [led, free, other] = [await admin.teams.create({ name: "Led" }), await admin.teams.create({ name: "Free" }), await admin.teams.create({ name: "Other" })];
    await admin.teams.setMember({ teamId: led.id, userId: id.cy, role: "lead" });
    const there = () => q("SELECT name FROM teams WHERE id IN (?, ?, ?) ORDER BY name", led.id, free.id, other.id);
    await expect(tess.teams.remove({ id: led.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await there()).toEqual([{ name: "Free" }, { name: "Led" }, { name: "Other" }]);
    expect(await q("SELECT user_id, role FROM team_members WHERE team_id = ?", led.id)).toEqual([{ user_id: id.cy, role: "lead" }]);
    await tess.teams.remove({ id: free.id });
    await admin.teams.remove({ id: led.id });
    await admin.teams.remove({ id: other.id });
    expect(await there()).toEqual([]);
  });
});
