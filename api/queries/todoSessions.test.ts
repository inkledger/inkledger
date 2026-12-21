// Time on a TODO left open overnight: it ends at the end of the day it began, on DST days too.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("./connection").q = async (text, ...params) => (await import("./connection")).q(text, ...params);

describe("a TODO stretch forgotten overnight", () => {
  let user = 0;

  beforeAll(async () => {
    await (await import("./connection")).resetDbForTests();
    [{ id: user }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('ts', 'Ts', 1) RETURNING id");
  });

  // The suite runs in Europe/Rome (vitest.config.ts): 25 October 2026 has 25 hours, 29 March 2026 has 23.
  it.each([
    ["a 25-hour day", new Date(2026, 9, 25, 9), new Date(2026, 9, 26, 8)],
    ["a 23-hour day", new Date(2026, 2, 29, 9), new Date(2026, 2, 30, 8)],
  ])("ends at the last instant of the day it began, on %s", async (_, began, now) => {
    const { closeStaleSession } = await import("./todoSessions");
    const { getDb } = await import("./connection");
    await q("DELETE FROM todo_sessions WHERE user_id = ?", user);
    await q("INSERT INTO todo_sessions (user_id, label, linked, started_at) VALUES (?, 'Write', 0, ?)", user, began.getTime());
    await closeStaleSession(getDb(), user, now);
    const [row] = await q<{ ended_at: string }>("SELECT ended_at FROM todo_sessions WHERE user_id = ?", user);
    const end = new Date(began.getFullYear(), began.getMonth(), began.getDate(), 23, 59, 59, 999);
    expect(Number(row.ended_at)).toBe(end.getTime());
  });
});
