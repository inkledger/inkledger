// A day-totals sink (Everhour) told of a deleted worklog sets the day's total
// again: with the time left on that worklog's own tracker only, never another
// tracker's time that shares its issue key.
import { beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

type Call = { trackerConnectionId: number; key: string; date: string; seconds: number };
const calls = vi.hoisted((): Call[] => []);
/** Run once inside the next setDayTotal, as an edit landing while the push is under way. */
const during = vi.hoisted(() => ({ edit: null as null | (() => Promise<void>) }));
vi.mock("../providers/registry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../providers/registry")>();
  const { everhourSink } = await import("../providers/everhour/adapter");
  const sink = {
    ...everhourSink,
    entries: {
      list: async () => [],
      setDayTotal: async (_x: unknown, ref: { trackerConnectionId: number; issue: { key: string } }, _t: unknown, date: string, seconds: number) => {
        calls.push({ trackerConnectionId: ref.trackerConnectionId, key: ref.issue.key, date, seconds });
        const edit = during.edit;
        during.edit = null;
        if (edit) await edit();
        // As Everhour answers: the issue's one entry that day, the same for every worklog on it.
        return seconds === 0 ? null : { remoteId: `${ref.issue.key}@${date}`, span: { kind: "dayTotal", date, seconds } };
      },
    },
  };
  return { ...real, sinkAdapter: (type: string) => (type === "everhour" ? sink : null), sinkStatus: (type: string) => (type === "everhour" ? "built" : "planned") };
});

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

describe("a day-totals sink after a delete", () => {
  let userId = 0;
  let a = 0;
  let b = 0;
  let sinkId = 0;
  let issueA = 0;

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    const { sealSecret } = await import("../lib/crypto");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('d', 'D', 1) RETURNING id");
    userId = u.id;
    const conn = async (type: string, base: string) => {
      const [c] = await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, ?, ?, 'me', '{}', 'x', 1) RETURNING id", userId, type, base);
      await q("UPDATE connections SET encrypted_secret = ? WHERE id = ?", sealSecret("t", c.id), c.id);
      return c.id;
    };
    a = await conn("gitlab", "https://a.example");
    b = await conn("gitlab", "https://b.example");
    sinkId = await conn("everhour", "https://api.everhour.com");
    const issue = async (connectionId: number) =>
      (await q<{ id: number }>("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, 'r-1', 'FAKE-1', 'Same key', 'To Do', 'FAKE', 'Fake', 'u', 1) RETURNING id", userId, connectionId))[0].id;
    issueA = await issue(a);
    await issue(b);
    await q("INSERT INTO sink_mappings (sink_connection_id, container_id, target_remote_id, target_name, target_path, activity_id) VALUES (?, NULL, 't-1', 'Build', '[]', NULL)", sinkId);
    const day = Date.parse("2026-10-21T09:00:00+02:00");
    const wl = (connectionId: number, remoteId: string, seconds: number) =>
      q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, 'FAKE-1', ?, ?, ?, '', 1)", userId, connectionId, remoteId, seconds, day);
    // Left on A after the delete: 30 min. On B, the same key: 2 h.
    await wl(a, "a-left", 1800);
    await wl(b, "b-1", 7200);
  });

  it("A's day is set again with A's time only", async () => {
    const started = Date.parse("2026-10-21T10:00:00+02:00");
    // A's deleted worklog: its sink delete, due (no worklog holds it), tied to A's issue.
    await q("INSERT INTO outbox (user_id, connection_id, item_id, kind, issue_key, jira_worklog_id, time_spent_seconds, started, created_at) VALUES (?, ?, ?, 'delete', 'FAKE-1', 'ev-1', 3600, ?, 1)", userId, sinkId, issueA, started);
    await (await import("./extraSinks")).pushSinks(userId);
    expect(calls).toEqual([{ trackerConnectionId: a, key: "FAKE-1", date: "2026-10-21", seconds: 1800 }]);
  });

  it("a worklog moved to another day: the old day's total is set again too, without it", async () => {
    const { markForSinks, pushSinks } = await import("./extraSinks");
    const [w] = await q<{ id: number }>(
      "INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, 'FAKE-1', 'a-move', 3600, ?, '', 1) RETURNING id",
      userId,
      a,
      Date.parse("2026-10-22T09:00:00+02:00"),
    );
    await markForSinks(userId, w.id);
    await pushSinks(userId);
    calls.length = 0;
    await q("UPDATE worklogs SET started = ? WHERE id = ?", Date.parse("2026-10-23T09:00:00+02:00"), w.id);
    await markForSinks(userId, w.id);
    await pushSinks(userId);
    expect(calls).toEqual(
      expect.arrayContaining([
        { trackerConnectionId: a, key: "FAKE-1", date: "2026-10-23", seconds: 3600 },
        { trackerConnectionId: a, key: "FAKE-1", date: "2026-10-22", seconds: 0 },
      ]),
    );
  });

  it("an edit landing while the push is under way stays due: never marked sent with the old time", async () => {
    const { markForSinks, pushSinks } = await import("./extraSinks");
    const [w] = await q<{ id: number }>(
      "INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, 'FAKE-1', 'a-race', 1200, ?, '', 1) RETURNING id",
      userId,
      a,
      Date.parse("2026-10-24T09:00:00+02:00"),
    );
    await markForSinks(userId, w.id);
    during.edit = async () => {
      await q("UPDATE worklogs SET time_spent_seconds = 2400 WHERE id = ?", w.id);
      await markForSinks(userId, w.id);
    };
    await pushSinks(userId);
    expect(await q("SELECT state FROM worklog_sinks WHERE worklog_id = ? AND sink_connection_id = ?", w.id, sinkId)).toEqual([{ state: "pending" }]);
    calls.length = 0;
    await pushSinks(userId);
    expect(calls).toContainEqual({ trackerConnectionId: a, key: "FAKE-1", date: "2026-10-24", seconds: 2400 });
    expect(await q("SELECT state FROM worklog_sinks WHERE worklog_id = ? AND sink_connection_id = ?", w.id, sinkId)).toEqual([{ state: "synced" }]);
  });

  it("two worklogs on one issue and day share its entry: both synced, and deleting one sets the day to the other's time", async () => {
    const { holdSinkDeletes, markForSinks, pushSinks } = await import("./extraSinks");
    const wl = async (remoteId: string, seconds: number, at: string) =>
      (
        await q<{ id: number }>(
          "INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (?, ?, 'FAKE-1', ?, ?, ?, '', 1) RETURNING id",
          userId,
          a,
          remoteId,
          seconds,
          Date.parse(at),
        )
      )[0].id;
    const first = await wl("a-day-1", 1500, "2026-10-26T09:00:00+01:00");
    const second = await wl("a-day-2", 900, "2026-10-26T11:00:00+01:00");
    await markForSinks(userId, first);
    await markForSinks(userId, second);
    await pushSinks(userId);
    const link = (id: number) => q("SELECT state, last_error, pushed_day FROM worklog_sinks WHERE worklog_id = ? AND sink_connection_id = ?", id, sinkId);
    expect(await link(first)).toEqual([{ state: "synced", last_error: null, pushed_day: "2026-10-26" }]);
    expect(await link(second)).toEqual([{ state: "synced", last_error: null, pushed_day: "2026-10-26" }]);
    // The second deleted, as the route does: held, then gone, then the pass.
    const { getDb } = await import("../queries/connection");
    const { worklogs } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [w] = await getDb().select().from(worklogs).where(eq(worklogs.id, second));
    await holdSinkDeletes(w);
    await q("DELETE FROM worklogs WHERE id = ?", second);
    calls.length = 0;
    await pushSinks(userId);
    expect(calls).toEqual([{ trackerConnectionId: a, key: "FAKE-1", date: "2026-10-26", seconds: 1500 }]);
  });
});
