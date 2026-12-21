// What observing a pass costs and records (api/sync/observe.ts): the catalogue read once before
// it, once more only when it touched something, and every difference in the issue's activity.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countQueries } from "../testing/countQueries";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

describe("observing a pass", () => {
  let conn = { id: 0, userId: 0, remoteAccountId: "me" };

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('ob', 'Ob', 1) RETURNING id");
    const [c] = await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'gitlab', 'https://fake.example', 'me', '{}', 'x', 1) RETURNING id", u.id);
    conn = { id: c.id, userId: u.id, remoteAccountId: "me" };
  });

  beforeEach(async () => {
    await q("DELETE FROM issues");
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, 'r-1', 'FAKE-1', 'First', 'To Do', 'FAKE', 'Fake', 'u', 1)", conn.userId, conn.id);
  });

  it("a pass that touched nothing costs one read", async () => {
    const { observePass } = await import("./observe");
    const counter = countQueries();
    try {
      await observePass(conn, () => Promise.resolve({ seen: 0, gone: 0, missing: 0 }));
      expect(counter.n).toBe(1);
    } finally {
      counter.stop();
    }
  });

  it("a pass that listed issues without changing them costs two", async () => {
    const { observePass } = await import("./observe");
    const counter = countQueries();
    try {
      await observePass(conn, () => Promise.resolve({ seen: 1, gone: 0, missing: 0 }));
      expect(counter.n).toBe(2);
    } finally {
      counter.stop();
    }
  });

  it("a changed status goes to the activity, a new assignment to the user's news", async () => {
    const { observePass } = await import("./observe");
    await observePass(conn, async () => {
      await q("UPDATE issues SET status = 'Doing', assignee_id = 'me' WHERE key = 'FAKE-1'");
      return { seen: 1, gone: 0, missing: 0 };
    });
    expect(await q("SELECT field, from_value, to_value FROM activity")).toEqual([{ field: "status", from_value: "To Do", to_value: "Doing" }]);
    expect(await q("SELECT kind, issue_key FROM notifications")).toEqual([{ kind: "assigned", issue_key: "FAKE-1" }]);
  });
});
