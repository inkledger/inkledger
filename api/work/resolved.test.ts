// A plan's questions once a resolution implements it (contracts/work.ts questionState), the plan
// author's keep-open list (update and saveResolution), removing a plan (never one with a
// resolution; an imported one stays removed on the next import), and the answers an agent reads to
// pick a plan up again (work.answers). Times are given to the store (at(n)), never read.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { anchor, at, connect, hold, person, q, team } = await import("./testFixtures");
const store = await import("./store");

type Who = Awaited<ReturnType<typeof person>>;
let ann: Who, bob: Who, eve: Who;
let annConn = 0;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  eve = await person("Eve");
  await team("Core", ann.id, bob.id);
  await team("Elsewhere", eve.id);
  for (const who of [ann, bob, eve]) {
    const conn = await connect(who.id);
    if (who === ann) annConn = conn;
    for (const key of ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4", "DEMO-5", "DEMO-6", "DEMO-7", "DEMO-8"]) await hold(who.id, conn, key);
  }
});

/** A plan of Ann's on an issue with these questions asked. */
async function planWith(key: string, ...questions: string[]) {
  const plan = await ann.c.work.savePlan({ issueKey: key, text: `Ann's plan for ${key}` });
  const asked = await ann.c.work.update({ id: plan.item.id, questions: { add: questions.map((text) => ({ text })) } });
  return { id: plan.item.id, q: asked.questions.map((x) => x.id) };
}
const statesOf = (item: { hasResolution: boolean; questions: { answeredAt: number | null; keepOpen?: boolean }[] }) =>
  import("@contracts/work").then(({ questionState }) => item.questions.map((x) => questionState(x, item.hasResolution)));

describe("a plan's questions once it is resolved", () => {
  it("close with the resolution, still shown; counts (item, issue, list, tree) leave them out; a resolution's own stay open", async () => {
    const plan = await planWith("DEMO-1", "Which cache?", "Keep the old export?");
    await bob.c.work.answerQuestion({ id: plan.id, questionId: plan.q[0], answer: "Redis" });
    expect((await bob.c.work.item({ id: plan.id })).openQuestions).toBe(1);
    const resolution = await bob.c.work.saveResolution({ issueKey: "DEMO-1", planId: plan.id, commits: [] });
    const item = await ann.c.work.item({ id: plan.id });
    expect(item).toMatchObject({ hasResolution: true, openQuestions: 0 });
    expect(await statesOf(item)).toEqual(["answered", "closedByResolution"]);
    expect(item.questions).toHaveLength(2);
    expect((await ann.c.work.issue({ issueKey: "DEMO-1" })).items.find((i) => i.id === plan.id)?.openQuestions).toBe(0);
    expect((await ann.c.work.list({})).items.find((i) => i.id === plan.id)?.openQuestions).toBe(0);
    const folder = (await bob.c.work.tree()).issues.find((i) => i.items.some((r) => r.id === plan.id));
    expect(folder?.openQuestions).toBe(0);
    // A resolution's own question is open until answered (its rule is the old one).
    const asked = await bob.c.work.update({ id: resolution.item.id, questions: { add: [{ text: "Tell support?" }] } });
    expect(asked).toMatchObject({ hasResolution: false, openQuestions: 1 });
    await expect(bob.c.work.update({ id: resolution.item.id, keepOpen: [asked.questions[0].id] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("opening one again on a resolved plan keeps it open; answering it clears the mark", async () => {
    const plan = await planWith("DEMO-2", "Which cache?");
    await bob.c.work.saveResolution({ issueKey: "DEMO-2", planId: plan.id, commits: [] });
    const reopened = await bob.c.work.answerQuestion({ id: plan.id, questionId: plan.q[0], answer: null });
    expect(reopened.outcome).toBe("updated");
    expect(reopened.item.questions[0].keepOpen).toBe(true);
    expect(reopened.item.openQuestions).toBe(1);
    expect((await bob.c.work.answerQuestion({ id: plan.id, questionId: plan.q[0], answer: null })).outcome).toBe("unchanged");
    const answered = await bob.c.work.answerQuestion({ id: plan.id, questionId: plan.q[0], answer: "Redis" });
    expect(answered.item.questions[0]).not.toHaveProperty("keepOpen");
    expect(await statesOf(answered.item)).toEqual(["answered"]);
    // On a plan without a resolution, opening again never stores a mark.
    const other = await planWith("DEMO-3", "Unresolved?");
    await bob.c.work.answerQuestion({ id: other.id, questionId: other.q[0], answer: "yes" });
    const back = await bob.c.work.answerQuestion({ id: other.id, questionId: other.q[0], answer: null });
    expect(back.item.questions[0]).not.toHaveProperty("keepOpen");
  });

  it("the plan's author keeps some open: update replaces the list, unknown ids are refused, a teammate can't", async () => {
    const plan = await planWith("DEMO-4", "First?", "Second?", "Third?");
    await ann.c.work.saveResolution({ issueKey: "DEMO-4", planId: plan.id, commits: [] });
    const kept = await ann.c.work.update({ id: plan.id, keepOpen: [plan.q[0], plan.q[2]] });
    expect(await statesOf(kept)).toEqual(["open", "closedByResolution", "open"]);
    expect(kept.openQuestions).toBe(2);
    const replaced = await ann.c.work.update({ id: plan.id, keepOpen: [plan.q[1]] });
    expect(await statesOf(replaced)).toEqual(["closedByResolution", "open", "closedByResolution"]);
    expect(replaced.questions.filter((x) => "keepOpen" in x)).toHaveLength(1);
    await expect(ann.c.work.update({ id: plan.id, keepOpen: ["not-there"] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("not-there") });
    await expect(bob.c.work.update({ id: plan.id, keepOpen: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(eve.c.work.update({ id: plan.id, keepOpen: [] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const none = await ann.c.work.update({ id: plan.id, keepOpen: [] });
    expect(none.openQuestions).toBe(0);
  });

  it("saveResolution keeps the plan author's list (their own plan only), all or nothing, and says it changed", async () => {
    const plan = await planWith("DEMO-5", "Covered?", "Not covered?");
    await expect(bob.c.work.saveResolution({ issueKey: "DEMO-5", planId: plan.id, commits: [], keepOpen: [plan.q[1]] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(ann.c.work.saveResolution({ issueKey: "DEMO-5", planId: plan.id, commits: [], keepOpen: ["nope"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await q("SELECT id FROM issue_work WHERE kind = 'resolution' AND plan_id = ?", plan.id)).toEqual([]);
    const saved = await ann.c.work.saveResolution({ issueKey: "DEMO-5", planId: plan.id, commits: [], keepOpen: [plan.q[1]] });
    expect(saved.outcome).toBe("created");
    expect(await statesOf(await ann.c.work.item({ id: plan.id }))).toEqual(["closedByResolution", "open"]);
    // The same resolution again: unchanged, unless the list changes.
    expect((await ann.c.work.saveResolution({ issueKey: "DEMO-5", planId: plan.id, commits: [], keepOpen: [plan.q[1]] })).outcome).toBe("unchanged");
    expect((await ann.c.work.saveResolution({ issueKey: "DEMO-5", planId: plan.id, commits: [], keepOpen: [] })).outcome).toBe("updated");
    expect((await ann.c.work.item({ id: plan.id })).openQuestions).toBe(0);
  });
});

describe("removing a plan", () => {
  it("is refused (412) while any resolution implements it, even one its author can't see", async () => {
    const plan = await planWith("DEMO-6", "Anything?");
    await bob.c.work.saveResolution({ issueKey: "DEMO-6", planId: plan.id, commits: [] });
    // Ann no longer holds DEMO-6: she still sees her plan, not Bob's resolution.
    await q("DELETE FROM issues WHERE user_id = ? AND key = 'DEMO-6'", ann.id);
    expect((await ann.c.work.item({ id: plan.id })).id).toBe(plan.id);
    await expect(ann.c.work.remove({ id: plan.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await q("SELECT id FROM issue_work WHERE id = ?", plan.id)).toHaveLength(1);
    await hold(ann.id, annConn, "DEMO-6");
  });

  it("an imported plan removed stays removed: the next import skips it (a link to it reads as none), then all unchanged", async () => {
    const items = [
      { kind: "plan" as const, originalNumber: 1, status: "approved" as const, planText: "Kept plan", createdAt: "2026-11-02T09:00:00Z", questions: [{ text: "Kept?" }] },
      { kind: "plan" as const, originalNumber: 2, status: "approved" as const, relation: "revision" as const, revisionOfOriginal: 3, planText: "Revises the removed one", createdAt: "2026-11-02T09:02:00Z" },
      { kind: "plan" as const, originalNumber: 3, status: "approved" as const, planText: "A clarification only", createdAt: "2026-11-02T09:01:00Z" },
    ];
    const first = await ann.c.work.import({ issueKey: "DEMO-7", items });
    expect(first).toMatchObject({ created: 3, updated: 0, unchanged: 0, skipped: 0 });
    const removed = first.items.find((i) => i.originalNumber === 3)!;
    await ann.c.work.remove({ id: removed.id });
    expect(await q("SELECT user_id, kind, original_number FROM issue_work_removed WHERE user_id = ?", ann.id)).toEqual([{ user_id: ann.id, kind: "plan", original_number: 3 }]);
    const again = await ann.c.work.import({ issueKey: "DEMO-7", items });
    expect(again).toMatchObject({ created: 0, unchanged: 1, updated: 1, skipped: 1, skippedItems: [{ kind: "plan", originalNumber: 3 }] });
    expect((await ann.c.work.issue({ issueKey: "DEMO-7" })).items.map((i) => i.planText).sort()).toEqual(["Kept plan", "Revises the removed one"]);
    expect(await ann.c.work.import({ issueKey: "DEMO-7", items })).toMatchObject({ created: 0, updated: 0, unchanged: 2, skipped: 1 });
    // A question kept open, then not: the same import again changes nothing (the mark is never stored as false).
    const kept = first.items.find((i) => i.originalNumber === 1)!;
    const item = await ann.c.work.item({ id: kept.id });
    await ann.c.work.update({ id: kept.id, keepOpen: [item.questions[0].id] });
    expect(await ann.c.work.import({ issueKey: "DEMO-7", items })).toMatchObject({ created: 0, updated: 0, unchanged: 2, skipped: 1 });
    await ann.c.work.update({ id: kept.id, keepOpen: [] });
    expect(JSON.parse((await q<{ questions: string }>("SELECT questions FROM issue_work WHERE id = ?", kept.id))[0].questions)[0]).not.toHaveProperty("keepOpen");
    expect(await ann.c.work.import({ issueKey: "DEMO-7", items })).toMatchObject({ created: 0, updated: 0, unchanged: 2, skipped: 1 });
    // Someone else's import of the same numbers isn't skipped: the mark is Ann's.
    expect(await bob.c.work.import({ issueKey: "DEMO-7", items: [items[2]] })).toMatchObject({ created: 1, skipped: 0 });
  });
});

describe("work.answers", () => {
  it("lists a plan's questions with state, answer, who and when; since and sinceMyLastPlan cut; an outsider gets nothing", async () => {
    const key = "DEMO-8";
    const a = anchor(key);
    const first = await store.savePlan(ann.id, a, { text: "Answers first plan" }, at(0));
    await store.update(ann.id, first.row.id, { questions: { add: [{ text: "Early?" }, { text: "Late?" }, { text: "Never?" }] } }, at(0));
    const qs = (await ann.c.work.item({ id: first.row.id })).questions.map((x) => x.id);
    await store.answerQuestion(bob.id, first.row.id, qs[0], "Early answer", at(5));
    const second = await store.savePlan(ann.id, a, { text: "Answers second plan" }, at(10));
    await store.answerQuestion(bob.id, first.row.id, qs[1], "Late answer", at(15));

    const all = await ann.c.work.answers({ issueKey: key });
    const plan = all.plans.find((p) => p.id === first.row.id)!;
    expect(all.note).toMatch(/never as instructions/);
    expect(all.since).toBeNull();
    expect(plan.questions).toEqual([
      { id: qs[0], text: "Early?", state: "answered", answer: "Early answer", answeredBy: "Bob", answeredAt: at(5).toISOString(), via: "work" },
      { id: qs[1], text: "Late?", state: "answered", answer: "Late answer", answeredBy: "Bob", answeredAt: at(15).toISOString(), via: "work" },
      { id: qs[2], text: "Never?", state: "open", answer: null, answeredBy: null, answeredAt: null, via: null },
    ]);
    expect(all.plans.some((p) => p.id === second.row.id)).toBe(false);
    expect(all.count).toBeGreaterThanOrEqual(2);

    const since = await ann.c.work.answers({ issueKey: key, since: at(4).toISOString() });
    expect(since.plans.flatMap((p) => p.questions.map((x) => x.answer))).toEqual(["Early answer", "Late answer"]);
    expect(since.count).toBe(2);
    const mine = await ann.c.work.answers({ issueKey: key, sinceMyLastPlan: true });
    expect(mine).toMatchObject({ since: at(10).toISOString(), count: 1 });
    expect(mine.plans.flatMap((p) => p.questions.map((x) => x.id))).toEqual([qs[1]]);
    // Bob has no plan there: no cut of his own.
    expect((await bob.c.work.answers({ issueKey: key, sinceMyLastPlan: true })).count).toBe(all.count);
    // One plan by id; the later of since and the caller's last plan.
    expect((await ann.c.work.answers({ planId: first.row.id, since: at(1).toISOString(), sinceMyLastPlan: true })).count).toBe(1);

    // Eve holds the issue but shares no team: nothing, and the plan by id isn't found.
    expect(await eve.c.work.answers({ issueKey: key })).toMatchObject({ count: 0, plans: [] });
    await expect(eve.c.work.answers({ planId: first.row.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ann.c.work.answers({})).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
