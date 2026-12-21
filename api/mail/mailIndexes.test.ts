import { describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

describe("rows that point at a mail", () => {
  it("are found by the mail without reading their whole table", async () => {
    const { resetDbForTests, q } = await import("../queries/connection");
    await resetDbForTests();
    const rows = await q<{ tablename: string; indexdef: string }>(
      "SELECT tablename, indexdef FROM pg_indexes WHERE tablename IN ('todos', 'pinboard_notes', 'ideas')",
    );
    const leading = (table: string) => rows.filter((r) => r.tablename === table && /\(mail_id\)/.test(r.indexdef)).length;
    expect({ todos: leading("todos"), pinboard_notes: leading("pinboard_notes"), ideas: leading("ideas") }).toEqual({ todos: 1, pinboard_notes: 1, ideas: 1 });
  });
});
