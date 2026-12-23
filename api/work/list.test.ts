// A page of issue work across issues (api/work/store.ts listWork through work.list): keyset paging on
// (updated_at, id) newest first, and each filter, always within the rows the caller may see.
import { beforeAll, describe, expect, it } from "vitest";
import { WORK_PAGE_SIZE } from "@contracts/work";

process.env.DATABASE_URL = ":memory:";

const { BASE, connect, hold, person, q, team } = await import("./testFixtures");

type Who = Awaited<ReturnType<typeof person>>;
let me: Who, mate: Who, stranger: Who;
let teamId = 0;
let strangerTeam = 0;
const TOTAL = WORK_PAGE_SIZE + 13;

/** Plans written straight to the table: two rows share each change time (the id breaks the tie). */
async function plans(authorId: number, key: string, n: number, o: { status?: string; tags?: string; from?: number } = {}) {
  await q(
    "INSERT INTO issue_work (tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, tags, plan_text, created_at, updated_at) SELECT 'jira', ?, ?, ?, 'plan', g, ?, ?, ?, 'text', 1, 1000 + g / 2 FROM generate_series(?::int, ?::int) g",
    BASE,
    `r-${key}`,
    key,
    authorId,
    o.status ?? "approved",
    o.tags ?? "[]",
    o.from ?? 1,
    (o.from ?? 1) + n - 1,
  );
}

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  me = await person("Me");
  mate = await person("Mate");
  stranger = await person("Stranger");
  teamId = await team("Core", me.id, mate.id);
  strangerTeam = await team("Other", stranger.id);
  for (const who of [me, mate, stranger]) {
    const conn = await connect(who.id);
    for (const key of ["APP-1", "APP-2", "APP-3"]) await hold(who.id, conn, key);
  }
  await plans(me.id, "APP-1", TOTAL);
  await plans(mate.id, "APP-2", 3, { status: "pending", tags: '["perf"]' });
  await plans(mate.id, "APP-2", 2, { tags: '["db","perf"]', from: 4 });
  await plans(stranger.id, "APP-3", 4, { tags: '["perf"]', status: "pending" });
});

describe("listing issue work", () => {
  it("pages to the end newest first, with no duplicate and no gap", async () => {
    const seen: { id: string; updatedAt: number }[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await me.c.work.list({ cursor });
      expect(page.items.length).toBeLessThanOrEqual(WORK_PAGE_SIZE);
      seen.push(...page.items.map((i) => ({ id: i.id, updatedAt: i.updatedAt })));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(2);
    const all = await q<{ id: string; updated_at: number }>("SELECT id, updated_at FROM issue_work WHERE author_id IN (?, ?) ORDER BY updated_at DESC, id DESC", me.id, mate.id);
    expect(seen.map((s) => s.id)).toEqual(all.map((r) => r.id));
    expect(new Set(seen.map((s) => s.id)).size).toBe(TOTAL + 5);
  });

  it("says the authors with the first page only", async () => {
    const first = await me.c.work.list({});
    expect(first.authors.map((a) => a.id).sort()).toEqual([me.id, mate.id].sort());
    const next = await me.c.work.list({ cursor: first.nextCursor ?? "" });
    expect(next.items.length).toBeGreaterThan(0);
    expect(next.authors).toEqual([]);
  });

  it("filters by status, tag, author and team, within what the caller sees", async () => {
    const ids = async (f: Parameters<Who["c"]["work"]["list"]>[0]) => (await me.c.work.list(f)).items.map((i) => [i.authorId, i.status, i.tags]);
    expect(await ids({ status: "pending" })).toEqual(Array(3).fill([mate.id, "pending", ["perf"]]));
    expect((await ids({ tag: "perf" })).length).toBe(5);
    expect(await ids({ tag: "db" })).toEqual(Array(2).fill([mate.id, "approved", ["db", "perf"]]));
    expect((await ids({ authorId: mate.id })).length).toBe(5);
    expect(await ids({ authorId: stranger.id })).toEqual([]);
    expect((await ids({ teamId })).length).toBe(WORK_PAGE_SIZE);
    expect(await ids({ teamId: strangerTeam })).toEqual([]);
    const authors = (await me.c.work.list({})).authors.map((a) => a.id).sort();
    expect(authors).toEqual([me.id, mate.id].sort());
  });

  it("the stranger sees only their own, whatever they filter", async () => {
    expect((await stranger.c.work.list({ tag: "perf" })).items.map((i) => i.authorId)).toEqual(Array(4).fill(stranger.id));
    expect(await stranger.c.work.list({ teamId })).toMatchObject({ items: [], nextCursor: null });
  });
});
