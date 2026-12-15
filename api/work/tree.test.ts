// Notes › Work's reads (api/work/tree.ts, work.tree and work.item): the tree groups what the caller
// sees by issue, with the title and connection of the caller's own catalogue row, the state over every
// visible row, no plan text and no one else's session; an item is read in full by whoever sees it,
// its author even after losing the issue.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { OTHER_BASE, connect, hold, person, q, team } = await import("./testFixtures");

type Who = Awaited<ReturnType<typeof person>>;
let author: Who, mate: Who, outsider: Who, other: Who;
let teamId = 0;
let plan = "";
let resolution = "";
let lone = "";
let elsewhere = 0;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  author = await person("Author");
  mate = await person("Mate");
  outsider = await person("Outsider");
  other = await person("Other");
  teamId = await team("Core", author.id, mate.id, other.id);
  await team("Elsewhere", outsider.id);
  for (const who of [author, mate, outsider]) {
    const conn = await connect(who.id);
    await hold(who.id, conn, "APP-1");
    await hold(who.id, conn, "APP-2");
  }
  // The same key on another tracker: another issue, another folder (Other holds both).
  await hold(other.id, await connect(other.id), "APP-1");
  elsewhere = await connect(other.id, OTHER_BASE);
  await hold(other.id, elsewhere, "APP-1");
  await q("UPDATE issues SET summary = 'Export is slow' WHERE key = 'APP-1' AND user_id = ?", mate.id);
  plan = (await author.c.work.savePlan({ issueKey: "APP-1", text: "# Plan\n\nThe whole text", session: { id: "sess-1", title: "Speed up export" } })).item.id;
  await author.c.work.update({ id: plan, tags: ["perf"], summary: "Cache the export" });
  resolution = (await author.c.work.saveResolution({ issueKey: "APP-1", commits: [], sections: { problem: "Slow" } })).item.id;
  lone = (await author.c.work.savePlan({ issueKey: "APP-2", text: "Another plan" })).item.id;
  await author.c.work.setIssue({ issueKey: "APP-1", verified: true });
  await other.c.work.savePlan({ issueKey: "APP-1", connectionId: elsewhere, text: "Elsewhere" });
});

describe("work.tree", () => {
  it("groups a teammate's view by issue, with their own title and connection, state and verified", async () => {
    const tree = await mate.c.work.tree();
    const app1 = tree.issues.find((i) => i.issueKey === "APP-1");
    expect(app1).toMatchObject({ title: "Export is slow", state: "resolved" });
    expect(app1?.connectionId).toBeGreaterThan(0);
    expect(app1?.verifiedAt).not.toBeNull();
    // The tracker's status from the caller's own catalogue row; updated = the latest change to its rows or info.
    expect(app1?.trackerStatus).toBe("To Do");
    expect(app1?.updatedAt).toBeGreaterThanOrEqual(Math.max(...(app1?.items ?? []).map((i) => i.updatedAt)));
    expect(app1?.updatedAt).toBeGreaterThanOrEqual(app1?.verifiedAt ?? 0);
    expect(app1?.items.map((i) => i.id)).toEqual([plan, resolution]);
    expect(tree.issues.find((i) => i.issueKey === "APP-2")).toMatchObject({ state: "inProgress" });
    expect(tree.authors).toEqual([{ id: author.id, name: "Author" }]);
    expect(tree.tags).toEqual(["perf"]);
    expect(tree.teams).toEqual([expect.objectContaining({ id: teamId, memberIds: [author.id] })]);
    expect(tree.truncated).toBe(false);
  });

  it("never carries plan text or the author's session to anyone else", async () => {
    const tree = await mate.c.work.tree();
    const text = JSON.stringify(tree);
    expect(text).not.toMatch(/The whole text|sess-1|Speed up export/);
    expect(tree.issues.flatMap((i) => i.items).every((i) => i.planText === "" && i.session === null)).toBe(true);
  });

  it("the author keeps their session; the same key on another tracker is another folder", async () => {
    const tree = await other.c.work.tree();
    const ids = new Set(tree.issues.map((i) => i.id));
    expect(tree.issues.filter((i) => i.issueKey === "APP-1")).toHaveLength(2);
    expect(ids.size).toBe(tree.issues.length);
    const own = (await author.c.work.tree()).issues.flatMap((i) => i.items).find((i) => i.id === plan);
    expect(own?.session).toMatchObject({ id: "sess-1", title: "Speed up export" });
  });

  it("counts open questions per row and folder, names who answered, and keeps answerers out of the author selector", async () => {
    const asked = await author.c.work.update({ id: resolution, questions: { add: [{ text: "Ship it on Friday?" }, { text: "Tell support?" }] } });
    await mate.c.work.answerQuestion({ id: resolution, questionId: asked.questions[0].id, answer: "Yes" });
    const tree = await mate.c.work.tree();
    const app1 = tree.issues.find((i) => i.items.some((x) => x.id === resolution));
    const row = app1?.items.find((x) => x.id === resolution);
    expect(row?.openQuestions).toBe(1);
    expect(row?.questions.map((x) => [x.text, x.answeredByName])).toEqual([
      ["Ship it on Friday?", "Mate"],
      ["Tell support?", null],
    ]);
    expect(app1?.openQuestions).toBe(1);
    expect(tree.authors).toEqual([{ id: author.id, name: "Author" }]);
    await mate.c.work.answerQuestion({ id: resolution, questionId: asked.questions[1].id, answer: "" });
    expect((await mate.c.work.tree()).issues.find((i) => i.id === app1?.id)?.openQuestions).toBe(0);
  });

  it("an outsider holding the issue sees nothing", async () => {
    expect((await outsider.c.work.tree()).issues).toEqual([]);
  });

  it("an author who lost the issue still has the folder, by the key it was saved with, without a connection", async () => {
    await q("DELETE FROM issues WHERE user_id = ? AND key = 'APP-2'", author.id);
    const app2 = (await author.c.work.tree()).issues.find((i) => i.items.some((x) => x.id === lone));
    expect(app2).toMatchObject({ issueKey: "APP-2", connectionId: null, title: null, trackerStatus: null });
  });
});

describe("work.item", () => {
  it("reads a visible row in full, session for its author only", async () => {
    expect(await mate.c.work.item({ id: plan })).toMatchObject({ planText: "# Plan\n\nThe whole text", session: null, summary: "Cache the export" });
    expect(await author.c.work.item({ id: plan })).toMatchObject({ session: { id: "sess-1" } });
  });

  it("its author reads it without the issue in the catalogue", async () => {
    expect(await author.c.work.item({ id: lone })).toMatchObject({ planText: "Another plan" });
  });

  it("is not found for someone who can't see it", async () => {
    await expect(outsider.c.work.item({ id: plan })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
