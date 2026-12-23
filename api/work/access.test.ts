// Who sees issue work (api/work/access.ts): the author always; someone else when they hold the issue
// in their own catalogue on a live connection AND share a team with the author (an erased author's:
// the catalogue alone). Checked through the real router, with the session left out for non-authors.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { OTHER_BASE, connect, hold, person, q, team } = await import("./testFixtures");

type Who = Awaited<ReturnType<typeof person>>;
let author: Who, mate: Who, outsider: Who, mateNoIssue: Who, mateArchived: Who, mateOtherTracker: Who;
let planId = "";

const ids = async (who: Who, issueKey = "APP-1") => (await who.c.work.issue({ issueKey })).items.map((i) => i.id);
const listed = async (who: Who) => (await who.c.work.list({})).items.map((i) => i.id);

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  author = await person("Author");
  mate = await person("Mate");
  outsider = await person("Outsider");
  mateNoIssue = await person("NoIssue");
  mateArchived = await person("Archived");
  mateOtherTracker = await person("OtherTracker");
  await team("Core", author.id, mate.id, mateNoIssue.id, mateArchived.id, mateOtherTracker.id);
  await team("Elsewhere", outsider.id);
  for (const who of [author, mate, outsider]) await hold(who.id, await connect(who.id), "APP-1");
  // The teammate without the issue holds another one (so the page resolves an issue for them).
  await hold(mateNoIssue.id, await connect(mateNoIssue.id), "APP-2");
  // Holds it, but on a connection since archived; and on another tracker with the same id.
  const archived = await connect(mateArchived.id);
  await hold(mateArchived.id, archived, "APP-1");
  await q("UPDATE connections SET archived_at = 1 WHERE id = ?", archived);
  await hold(mateArchived.id, await connect(mateArchived.id), "APP-3");
  await hold(mateOtherTracker.id, await connect(mateOtherTracker.id, OTHER_BASE), "APP-1");
  const saved = await author.c.work.savePlan({ issueKey: "APP-1", text: "Plan of the author", sourceId: "src-1", session: { id: "sess-1", title: "Session title", project: "app" } });
  planId = saved.item.id;
});

describe("seeing issue work", () => {
  it("the author sees their own, session included", async () => {
    const [item] = (await author.c.work.issue({ issueKey: "APP-1" })).items;
    expect(item).toMatchObject({ id: planId, session: { id: "sess-1", title: "Session title", project: "app", sourceId: "src-1" } });
    expect(await listed(author)).toEqual([planId]);
  });

  it("a teammate holding the issue sees it, without the author's session", async () => {
    const view = await mate.c.work.issue({ issueKey: "APP-1" });
    expect(view.items.map((i) => i.id)).toEqual([planId]);
    expect(view.items[0]).toMatchObject({ planText: "Plan of the author", authorName: "Author", authorUsername: expect.stringMatching(/^Author\d+$/), session: null });
    expect(JSON.stringify(view)).not.toMatch(/sess-1|Session title|src-1/);
    const page = await mate.c.work.list({});
    expect(page.items.map((i) => i.id)).toEqual([planId]);
    expect(page.items[0]).toMatchObject({ session: null, planText: "" });
    expect(page.authors).toEqual([{ id: author.id, name: "Author" }]);
  });

  it("someone holding the issue in another team does not", async () => {
    expect(await ids(outsider)).toEqual([]);
    expect(await listed(outsider)).toEqual([]);
    expect((await outsider.c.work.list({})).authors).toEqual([]);
  });

  it("a teammate without the issue in their catalogue (or only on an archived connection, or another tracker) does not", async () => {
    expect(await listed(mateNoIssue)).toEqual([]);
    await expect(mateNoIssue.c.work.issue({ issueKey: "APP-1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await listed(mateArchived)).toEqual([]);
    expect(await listed(mateOtherTracker)).toEqual([]);
    expect(await ids(mateOtherTracker)).toEqual([]);
  });

  it("a teammate whose tracker no longer gives them the issue does not, nor writes on it, until it comes back", async () => {
    const moved = await person("Moved");
    await team("Movers", author.id, moved.id);
    await hold(moved.id, await connect(moved.id), "APP-1");
    expect(await listed(moved)).toContain(planId);
    await q("UPDATE issues SET gone_at = 1, gone_reason = 'missing' WHERE user_id = ?", moved.id);
    expect(await listed(moved)).toEqual([]);
    await expect(moved.c.work.issue({ issueKey: "APP-1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(moved.c.work.savePlan({ issueKey: "APP-1", text: "Not mine to write" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await q("UPDATE issues SET gone_at = NULL, gone_reason = NULL WHERE user_id = ?", moved.id);
    expect(await ids(moved)).toContain(planId);
  });

  it("the author sees their own even after losing the issue from their catalogue", async () => {
    const me = await person("Lone");
    await hold(me.id, await connect(me.id), "APP-4");
    const own = await me.c.work.savePlan({ issueKey: "APP-4", text: "mine alone" });
    await q("DELETE FROM issues WHERE user_id = ?", me.id);
    expect(await listed(me)).toEqual([own.item.id]);
  });

  it("an erased author's rows are seen by whoever holds the issue, whatever their team", async () => {
    const gone = await person("Gone");
    await hold(gone.id, await connect(gone.id), "APP-1");
    await team("Gone's", gone.id, mate.id);
    const theirs = await gone.c.work.savePlan({ issueKey: "APP-1", text: "Plan before erasure", session: { id: "gone-session" } });
    expect(await ids(outsider)).not.toContain(theirs.item.id);
    expect(await ids(mate)).toContain(theirs.item.id);
    // The erasure blanks their sessions and sets the author null (api/gdpr/erase.ts).
    const { getDb } = await import("../queries/connection");
    const { eraseUser } = await import("../gdpr/erase");
    await getDb().transaction((tx) => eraseUser(tx, gone.id));
    expect(await q("SELECT author_id, session_id FROM issue_work WHERE id = ?", theirs.item.id)).toEqual([{ author_id: null, session_id: null }]);
    expect(await ids(outsider)).toContain(theirs.item.id);
    expect(await ids(mate)).toContain(theirs.item.id);
    expect(await listed(mateNoIssue)).not.toContain(theirs.item.id);
    const [seen] = (await outsider.c.work.issue({ issueKey: "APP-1" })).items.filter((i) => i.id === theirs.item.id);
    expect(seen).toMatchObject({ authorId: null, authorName: null, authorUsername: null, session: null });
  });
});
