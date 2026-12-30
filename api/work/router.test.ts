// Issue work's procedures (api/routers/work.ts): every mutation writes its own audit event
// (protectedProcedure: audit-coverage.test.ts covers permProcedure only), a plan of someone else's
// changed on the way writes one more, and only an author changes a row: a teammate who sees it is
// refused, someone who can't see it finds nothing.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, person, q, team } = await import("./testFixtures");
const { flushAudit } = await import("../lib/audit");

type Who = Awaited<ReturnType<typeof person>>;
type Caller = Who["c"];
let ann: Who, bob: Who, eve: Who;
let teamId = 0;

/** The events of an action written since a mark (the highest id before). */
async function eventsSince(mark: number, action: string) {
  await flushAudit();
  return q<{ actor_user_id: number | null; target_type: string | null; target_id: string | null; target_owner_user_id: number | null; outcome: string; after: string | null }>(
    "SELECT actor_user_id, target_type, target_id, target_owner_user_id, outcome, after FROM audit_events WHERE id > ? AND action = ? ORDER BY id",
    mark,
    action,
  );
}
const lastId = async () => {
  await flushAudit();
  return (await q<{ id: number | null }>("SELECT max(id) AS id FROM audit_events"))[0].id ?? 0;
};

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  eve = await person("Eve");
  teamId = await team("Core", ann.id, bob.id);
  await team("Elsewhere", eve.id);
  for (const who of [ann, bob, eve]) {
    const conn = await connect(who.id);
    for (const key of ["APP-1", "APP-2", "APP-3"]) await hold(who.id, conn, key);
  }
});

/** The audit action a procedure records (the same name, but for answering a question). */
const actionOf = (path: string) => (path === "work.answerQuestion" ? "work.question.answer" : path);

/** Each mutation of the router, called once by Ann on her own things (in order: later ones use earlier ids). */
const MUTATIONS: Record<string, (c: Caller["work"], s: { plan: string }) => Promise<unknown>> = {
  "work.savePlan": (c) => c.savePlan({ issueKey: "APP-1", text: "Ann's plan" }),
  "work.update": (c, s) => c.update({ id: s.plan, topic: "Export", tags: ["perf"], questions: { add: [{ text: "Ann's question" }] } }),
  "work.answerQuestion": async (c, s) => c.answerQuestion({ id: s.plan, questionId: (await c.item({ id: s.plan })).questions[0].id, answer: "Ann's answer" }),
  "work.classify": (c, s) => c.classify({ id: s.plan, relation: "new" }),
  // On another issue: the plan moved and removed below has no resolution (one with a resolution stays).
  "work.saveResolution": (c) => c.saveResolution({ issueKey: "APP-3", commits: [{ hash: "abc123", repo: "app", date: "2026-11-02", subject: "fix" }] }),
  "work.saveAssessment": (c) => c.saveAssessment({ issueKey: "APP-2", batch: "Triage", sections: { verdict: "partial", comment: "Ann's plan" } }),
  "work.setIssue": (c) => c.setIssue({ issueKey: "APP-1", description: "What we know", related: ["APP-2"], verified: true }),
  "work.tags.add": (c) => c.tags.add({ teamId, tag: "perf", meaning: "Performance" }),
  "work.move": (c, s) => c.move({ id: s.plan, issueKey: "APP-2" }),
  "work.remove": (c, s) => c.remove({ id: s.plan }),
  "work.import": (c) => c.import({ issueKey: "APP-3", items: [{ kind: "plan", originalNumber: 7, status: "approved", planText: "Ann's plan", createdAt: "2026-11-02T09:00:00Z" }] }),
};

describe("auditing issue work", () => {
  it("lists a case for every mutation of the router", async () => {
    const { appRouter } = await import("../router");
    const isMutation = (p: unknown) => typeof p === "function" && "_def" in p && typeof p._def === "object" && p._def !== null && "type" in p._def && p._def.type === "mutation";
    const mutations = Object.entries(appRouter._def.procedures as Record<string, unknown>)
      .filter(([path, p]) => path.startsWith("work.") && isMutation(p))
      .map(([path]) => path);
    expect(mutations.sort()).toEqual(Object.keys(MUTATIONS).sort());
  });

  it("writes one event per mutation, by the caller, about the row and its author, without the plan's words", async () => {
    const s = { plan: "" };
    for (const [path, call] of Object.entries(MUTATIONS)) {
      const action = actionOf(path);
      const mark = await lastId();
      const out = await call(ann.c.work, s);
      if (action === "work.savePlan") s.plan = (out as { item: { id: string } }).item.id;
      const rowId = action === "work.saveResolution" || action === "work.saveAssessment" ? (out as { item: { id: string } }).item.id : s.plan;
      const events = await eventsSince(mark, action);
      expect.soft(events, action).toHaveLength(1);
      expect.soft(events[0], action).toMatchObject({ actor_user_id: ann.id, outcome: "ok" });
      expect.soft(events[0]?.after ?? "", action).not.toContain("Ann's plan");
      expect.soft(events[0]?.after ?? "", action).not.toMatch(/Ann's (question|answer)/);
      if (!action.startsWith("work.tags") && action !== "work.setIssue" && action !== "work.import") expect.soft(events[0], action).toMatchObject({ target_type: "issueWork", target_id: rowId, target_owner_user_id: ann.id });
    }
  });

  it("records an unchanged save too", async () => {
    await ann.c.work.savePlan({ issueKey: "APP-3", text: "same" });
    const mark = await lastId();
    expect(await ann.c.work.savePlan({ issueKey: "APP-3", text: "same" })).toMatchObject({ outcome: "unchanged" });
    expect(JSON.parse((await eventsSince(mark, "work.savePlan"))[0].after ?? "{}")).toMatchObject({ outcome: "unchanged", issueKey: "APP-3" });
  });

  it("revising a teammate's plan changes nothing of theirs; implementing it is recorded against its author", async () => {
    const hers = await ann.c.work.savePlan({ issueKey: "APP-2", text: "Ann's way" });
    const his = await bob.c.work.savePlan({ issueKey: "APP-2", text: "Bob's way" });
    let mark = await lastId();
    await bob.c.work.classify({ id: his.item.id, revisionOf: hers.item.id });
    await bob.c.work.classify({ id: his.item.id, relation: "new" });
    expect(await eventsSince(mark, "work.plan.status")).toEqual([]);
    expect((await ann.c.work.item({ id: hers.item.id })).status).toBe("approved");
    mark = await lastId();
    await bob.c.work.saveResolution({ issueKey: "APP-2", planId: hers.item.id, commits: [] });
    expect(await eventsSince(mark, "work.plan.status")).toEqual([expect.objectContaining({ actor_user_id: bob.id, target_id: hers.item.id, target_owner_user_id: ann.id })]);
    expect(JSON.parse((await eventsSince(mark, "work.plan.status"))[0].after ?? "{}")).toMatchObject({ status: "done", implemented: true, by: "work.saveResolution" });
  });
});

describe("moving and removing a plan teammates' rows point at", () => {
  it("records each row of someone else's that it changed against its author", async () => {
    const hers = await ann.c.work.savePlan({ issueKey: "APP-1", text: "Ann's base" });
    const his = await bob.c.work.savePlan({ issueKey: "APP-1", text: "Bob's base" });
    await ann.c.work.classify({ id: hers.item.id, revisionOf: his.item.id });
    let mark = await lastId();
    await bob.c.work.remove({ id: his.item.id });
    const unlinked = await eventsSince(mark, "work.plan.status");
    expect(unlinked).toEqual([expect.objectContaining({ actor_user_id: bob.id, target_id: hers.item.id, target_owner_user_id: ann.id })]);
    expect(JSON.parse(unlinked[0].after ?? "{}")).toMatchObject({ change: "unlinked", status: "approved", by: "work.remove" });
    expect(await ann.c.work.item({ id: hers.item.id })).toMatchObject({ relation: "unclassified", revisionOf: null });

    // A plan a colleague's resolution implements is neither moved nor removed (412), nothing changed.
    const plan = await bob.c.work.savePlan({ issueKey: "APP-1", text: "Bob's next" });
    const resolution = await ann.c.work.saveResolution({ issueKey: "APP-1", planId: plan.item.id, commits: [] });
    const before = await q("SELECT * FROM issue_work WHERE id IN (?, ?) ORDER BY kind", plan.item.id, resolution.item.id);
    mark = await lastId();
    await expect(bob.c.work.move({ id: plan.item.id, issueKey: "APP-3" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("resolution") });
    await expect(bob.c.work.remove({ id: plan.item.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await q("SELECT * FROM issue_work WHERE id IN (?, ?) ORDER BY kind", plan.item.id, resolution.item.id)).toEqual(before);
    expect(await eventsSince(mark, "work.plan.status")).toEqual([]);
    // The resolution itself may move: its link to the plan is cut, and the plan is open again, told to its author.
    mark = await lastId();
    await ann.c.work.move({ id: resolution.item.id, issueKey: "APP-3" });
    expect(await q("SELECT plan_id FROM issue_work WHERE id = ?", resolution.item.id)).toEqual([{ plan_id: null }]);
    const reopened = await eventsSince(mark, "work.plan.status");
    expect(reopened).toEqual([expect.objectContaining({ actor_user_id: ann.id, target_id: plan.item.id, target_owner_user_id: bob.id })]);
    expect(JSON.parse(reopened[0].after ?? "{}")).toMatchObject({ change: "restored", status: "approved", implemented: false, by: "work.move" });
  });
});

describe("only the author changes a row", () => {
  it("a teammate who sees the plan is refused (FORBIDDEN), the row unchanged", async () => {
    const plan = await ann.c.work.savePlan({ issueKey: "APP-3", text: "Ann's own" });
    const mine = await bob.c.work.savePlan({ issueKey: "APP-3", text: "Bob's own" });
    const before = await q("SELECT * FROM issue_work WHERE id = ?", plan.item.id);
    const id = plan.item.id;
    for (const call of [
      () => bob.c.work.update({ id, topic: "mine" }),
      () => bob.c.work.classify({ id, relation: "new" }),
      () => bob.c.work.classify({ id, revisionOf: mine.item.id }),
      () => bob.c.work.move({ id, issueKey: "APP-1" }),
      () => bob.c.work.remove({ id }),
      () => bob.c.work.update({ id, questions: { add: [{ text: "Bob's question" }] } }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await q("SELECT * FROM issue_work WHERE id = ?", plan.item.id)).toEqual(before);
  });

  it("someone who can't see it finds nothing (NOT_FOUND), even to revise or resolve against it", async () => {
    const plan = await ann.c.work.savePlan({ issueKey: "APP-3", text: "Ann's hidden" });
    const evePlan = await eve.c.work.savePlan({ issueKey: "APP-3", text: "Eve's" });
    const id = plan.item.id;
    for (const call of [
      () => eve.c.work.update({ id, topic: "mine" }),
      () => eve.c.work.classify({ id, relation: "new" }),
      () => eve.c.work.classify({ id: evePlan.item.id, revisionOf: id }),
      () => eve.c.work.saveResolution({ issueKey: "APP-3", planId: id, commits: [] }),
      () => eve.c.work.move({ id, issueKey: "APP-1" }),
      () => eve.c.work.remove({ id }),
      () => eve.c.work.answerQuestion({ id, questionId: "anything", answer: "mine" }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await eve.c.work.issue({ issueKey: "APP-3" })).items.map((i) => i.id)).toEqual([evePlan.item.id]);
  });

  it("tags go only to the caller's own teams", async () => {
    await expect(eve.c.work.tags.add({ teamId, tag: "eve", meaning: "" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(bob.c.work.tags.add({ teamId, tag: "Bad Tag", meaning: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await bob.c.work.tags.list()).map((t) => t.tag)).toEqual(["perf"]);
    expect(await eve.c.work.tags.list()).toEqual([]);
  });

  it("refuses a plan past the length limit with its own message", async () => {
    await expect(ann.c.work.savePlan({ issueKey: "APP-1", text: "x".repeat(65_001) })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("65") });
  });
});

describe("open questions", () => {
  it("a teammate answers one: the views name who asked and answered, the tree counts what is open, an outsider finds nothing", async () => {
    const plan = await ann.c.work.savePlan({ issueKey: "APP-2", text: "Ann's plan with questions" });
    const id = plan.item.id;
    const asked = await ann.c.work.update({ id, questions: { add: [{ text: "Which cache?" }, { text: "Keep the old export?" }] } });
    expect(asked.openQuestions).toBe(2);
    const [first, second] = asked.questions;
    expect(first).toMatchObject({ text: "Which cache?", askedBy: ann.id, askedByName: "Ann", answer: null, answeredByName: null });
    const folderOf = async (who: Who) => (await who.c.work.tree()).issues.find((i) => i.items.some((r) => r.id === id));
    expect((await folderOf(bob))?.openQuestions).toBeGreaterThanOrEqual(2);
    const before = (await folderOf(bob))?.openQuestions ?? 0;

    const mark = await lastId();
    const out = await bob.c.work.answerQuestion({ id, questionId: first.id, answer: "Redis" });
    expect(out.outcome).toBe("updated");
    expect(out.item.questions[0]).toMatchObject({ answer: "Redis", answeredBy: bob.id, answeredByName: "Bob" });
    expect(out.item.openQuestions).toBe(1);
    const events = await eventsSince(mark, "work.question.answer");
    expect(events).toEqual([expect.objectContaining({ actor_user_id: bob.id, target_type: "issueWork", target_id: id, target_owner_user_id: ann.id, outcome: "ok" })]);
    expect(JSON.parse(events[0].after ?? "{}")).toEqual({ issueKey: "APP-2", number: plan.item.number, questionId: first.id, answered: true, outcome: "updated" });
    expect(events[0].after).not.toContain("Redis");
    expect((await folderOf(bob))?.openQuestions).toBe(before - 1);
    // The issue's view and the list carry them too.
    expect((await ann.c.work.issue({ issueKey: "APP-2" })).items.find((i) => i.id === id)?.questions.map((q) => q.answer)).toEqual(["Redis", null]);
    expect((await ann.c.work.list({})).items.find((i) => i.id === id)?.openQuestions).toBe(1);

    await expect(eve.c.work.answerQuestion({ id, questionId: second.id, answer: "Mine" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.c.work.answerQuestion({ id, questionId: "not-there", answer: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.c.work.answerQuestion({ id, questionId: "../x", answer: "x" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await ann.c.work.item({ id })).questions[1]).toMatchObject({ answer: null });
  });
});
