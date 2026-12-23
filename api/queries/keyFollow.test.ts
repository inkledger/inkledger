// An issue renamed in place (a Jira move, a repository renamed): what hangs on its key follows it.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("./connection").q = async (text, ...params) => (await import("./connection")).q(text, ...params);

describe("an issue's new key", () => {
  let user = 0;
  let conn = 0;

  beforeAll(async () => {
    await (await import("./connection")).resetDbForTests();
    [{ id: user }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('kf', 'Kf', 1) RETURNING id");
    [{ id: conn }] = await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', 'https://x.example', 'me', '{}', 'x', 1) RETURNING id", user);
  });

  it("the timer's runs and shares, the agent's tracking and activity follow it; no open run is left behind", async () => {
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, '1', 'OLD-1', 'S', 'Open', 'OLD', 'P', 'u', 1)", user, conn);
    await q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at) VALUES (?, ?, 'OLD-1', 1)", user, conn);
    await q("INSERT INTO timer_shares (user_id, connection_id, issue_key, started_at, ended_at, share_bp, created_at) VALUES (?, ?, 'OLD-1', 1, 2, 5000, 1)", user, conn);
    const [{ id: key }] = await q<{ id: number }>("INSERT INTO agent_keys (user_id, key_hash, label, created_at) VALUES (?, 'h', 'l', 1) RETURNING id", user);
    await q("INSERT INTO agent_tracking (user_id, connection_id, issue_key, session_id, key_id, project, started_at, last_seen) VALUES (?, ?, 'OLD-1', 's1', ?, 'p', 1, 1)", user, conn, key);
    await q("UPDATE issues SET key = 'NEW-1' WHERE user_id = ? AND key = 'OLD-1'", user);
    const keys = async (table: string) => (await q<{ issue_key: string }>(`SELECT issue_key FROM ${table} WHERE user_id = ?`, user)).map((r) => r.issue_key);
    expect(await keys("timer_runs")).toEqual(["NEW-1"]);
    expect(await keys("timer_shares")).toEqual(["NEW-1"]);
    expect(await keys("agent_tracking")).toEqual(["NEW-1"]);
  });

  it("an issue is found by its tracker id through an index that needs no user (viewersOf, chat access)", async () => {
    const found = await q<{ def: string }>(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indrelid = 'issues'::regclass AND i.indkey[0] = (SELECT attnum FROM pg_attribute WHERE attrelid = 'issues'::regclass AND attname = 'connection_id') AND i.indkey[1] = (SELECT attnum FROM pg_attribute WHERE attrelid = 'issues'::regclass AND attname = 'jira_id')`);
    expect(found).toHaveLength(1);
  });

  it("an issue is found by its key on a connection through an index (every linked write looks it up)", async () => {
    const col = (name: string) => `(SELECT attnum FROM pg_attribute WHERE attrelid = 'issues'::regclass AND attname = '${name}')`;
    const found = await q<{ def: string }>(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indrelid = 'issues'::regclass AND i.indkey[0] = ${col("user_id")} AND i.indkey[1] = ${col("connection_id")} AND i.indkey[2] = ${col("key")}`);
    expect(found).toHaveLength(1);
  });

  it("every column pointing at an issue leads an index (a cleanup or a rename never scans a whole table)", async () => {
    const bare = await q<{ col: string }>(`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS col
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = 'issues'::regclass
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])
      ORDER BY 1`);
    expect(bare.map((r) => r.col)).toEqual([]);
  });
});
