// How plans hang together, whoever wrote them (docs/work/issue-work.md): the plan a resolution is of
// when it names none, one plan written out of several, a plan covered by a resolved one, and what
// opens again when a link goes. Times are given to the store (at(n)), never read.
import { beforeAll, describe, expect, it } from "vitest";
import { ISSUE_STATES } from "@contracts/work";

process.env.DATABASE_URL = ":memory:";

const { anchor, at, connect, hold, one, person, q, team } = await import("./testFixtures");
const { classify, listWork, move, remove, savePlan, saveResolution } = await import("./store");
const { importWork } = await import("./import");

type Who = Awaited<ReturnType<typeof person>>;
let ann: Who, bob: Who, cat: Who, eve: Who;
let held = 0;
/** A new issue Ann, Bob, Cat (one team) and Eve (in none of theirs) hold. */
async function issue() {
  const key = `LNK-${++held}`;
  for (const who of [ann, bob, cat, eve]) await hold(who.id, conns.get(who.id)!, key);
  return anchor(key);
}
const conns = new Map<number, number>();

type Row = { id: string; number: number; status: string; relation: string; implemented: boolean; superseded_by: string | null; revision_of: string | null; plan_text: string; issue_key: string };
const row = (id: string) => one<Row>("SELECT * FROM issue_work WHERE id = ?", id);
const mergesOf = async (id: string) => (await q<{ source_id: string }>("SELECT source_id FROM issue_work_merges WHERE plan_id = ? ORDER BY source_id", id)).map((m) => m.source_id);
const commit = (hash: string) => ({ hash, repo: "app", date: "2026-11-02", subject: `fix ${hash}` });
let clock = 0;
const plan = async (who: Who, a: ReturnType<typeof anchor>, text: string, o: { pending?: boolean; sourceId?: string; mergedFrom?: string[]; mergeInto?: string } = {}) => (await savePlan(who.id, a, { text, ...o }, at(++clock))).row;
const resolve = (who: Who, a: ReturnType<typeof anchor>, hash: string, planId?: string) => saveResolution(who.id, a, { planId, commits: [commit(hash)] }, at(++clock));
const viewOf = async (who: Who, a: ReturnType<typeof anchor>) => who.c.work.issue({ issueKey: a.issueKey });

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  [ann, bob, cat, eve] = [await person("Ann"), await person("Bob"), await person("Cat"), await person("Eve")];
  await team("Core", ann.id, bob.id, cat.id);
  for (const who of [ann, bob, cat, eve]) conns.set(who.id, await connect(who.id));
});

describe("the plan a resolution is of when it names none", () => {
  it("1: the author's latest approved plan, newer than the one they last resolved", async () => {
    const a = await issue();
    const first = await plan(ann, a, "first");
    expect((await resolve(ann, a, "a1")).row.planId).toBe(first.id);
    const second = await plan(ann, a, "second");
    await plan(ann, a, "third, not approved", { pending: true });
    expect((await resolve(ann, a, "a2")).row.planId).toBe(second.id);
  });

  it("1: asks when a plan still open revises or merges it, naming only plans the caller sees", async () => {
    const a = await issue();
    const mine = await plan(ann, a, "mine");
    const his = await plan(bob, a, "his");
    const merged = await plan(bob, a, "both", { mergedFrom: [mine.id, his.id] });
    const hidden = await plan(eve, a, "hidden");
    const asked = await resolve(ann, a, "b1").catch((e: unknown) => e);
    expect(asked).toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining(mine.id) });
    expect((asked as Error).message).toContain(merged.id);
    expect((asked as Error).message).not.toContain(hidden.id);
    expect(await q("SELECT id FROM issue_work WHERE issue_key = ? AND kind = 'resolution'", a.issueKey)).toEqual([]);
  });

  it("2: more commits go to the plan already resolved, never to a colleague's that waits, nor to an older one", async () => {
    const a = await issue();
    const old = await plan(ann, a, "old idea");
    const mine = await plan(ann, a, "mine");
    const his = await plan(bob, a, "his");
    const first = await resolve(ann, a, "c1");
    expect(first.row.planId).toBe(mine.id);
    const more = await resolve(ann, a, "c2");
    expect(more).toMatchObject({ outcome: "updated", row: { id: first.row.id, planId: mine.id } });
    for (const id of [his.id, old.id]) expect(await row(id)).toMatchObject({ status: "approved", implemented: false });
  });

  it("2: also when the plan resolved is a colleague's", async () => {
    const a = await issue();
    const his = await plan(bob, a, "his");
    const first = await resolve(ann, a, "d1");
    expect(first.row.planId).toBe(his.id);
    await plan(cat, a, "hers");
    expect(await resolve(ann, a, "d2")).toMatchObject({ outcome: "updated", row: { id: first.row.id } });
  });

  it("3: none of the author's approved: asks when a colleague's waits, else their latest", async () => {
    const a = await issue();
    const mine = await plan(ann, a, "mine, not approved", { pending: true });
    const his = await plan(bob, a, "his");
    await expect(resolve(ann, a, "e1")).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining(his.id) });
    await remove(bob.id, his.id);
    expect((await resolve(ann, a, "e2")).row.planId).toBe(mine.id);
  });

  it("4: without plans of their own, the only one waiting, a former member's too; several are asked about", async () => {
    const a = await issue();
    const his = await plan(bob, a, "his");
    await plan(cat, a, "hers, not approved", { pending: true });
    await q("UPDATE issue_work SET author_id = NULL WHERE id = ?", his.id);
    expect((await resolve(ann, a, "f1")).row.planId).toBe(his.id);
    const b = await issue();
    const [one, two] = [await plan(bob, b, "one"), await plan(cat, b, "two")];
    await expect(resolve(ann, b, "f2")).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(new RegExp(`${one.id}.*${two.id}`)) });
  });

  it("5: else none: a colleague's plan not approved, done or hidden is never picked", async () => {
    const a = await issue();
    const waiting = await plan(bob, a, "not approved", { pending: true });
    await plan(eve, a, "hidden");
    const done = await plan(cat, a, "done");
    await resolve(cat, a, "g0", done.id);
    expect((await resolve(ann, a, "g1")).row.planId).toBeNull();
    expect(await row(waiting.id)).toMatchObject({ status: "pending" });
  });
});

describe("where an issue stands with a merged plan", () => {
  /** P1 (Ann), P2 (Bob) and P3 (Ann) bringing them together, with these resolved. */
  async function standing(resolved: readonly (0 | 1 | 2)[]) {
    const a = await issue();
    const p1 = await plan(ann, a, "one");
    const p2 = await plan(bob, a, "two");
    const p3 = await plan(ann, a, "both", { mergedFrom: [p1.id, p2.id] });
    for (const n of resolved) await resolve([ann, bob, ann][n], a, `h${n}${held}`, [p1, p2, p3][n].id);
    return { a, plans: [p1, p2, p3], view: await viewOf(ann, a) };
  }

  it.each<[string, (0 | 1 | 2)[], (typeof ISSUE_STATES)[number], string[]]>([
    ["nothing resolved", [], "inProgress", []],
    ["the merged plan resolved", [2], "resolved", ["one", "two"]],
    ["only one of the originals", [0], "inProgress", []],
    ["both originals, not the merged plan", [0, 1], "inProgress", []],
    ["all three", [0, 1, 2], "resolved", []],
  ])("%s", async (_name, resolved, state, covered) => {
    const { view } = await standing(resolved);
    expect(view.state).toBe(state);
    expect(view.items.filter((i) => i.covered).map((i) => i.planText)).toEqual(covered);
  });

  it("both originals resolved, the merged plan removed: resolved", async () => {
    const { a, plans } = await standing([0, 1]);
    await remove(ann.id, plans[2].id);
    expect((await viewOf(ann, a)).state).toBe("resolved");
  });

  it("covered is a fact of the plan, never saved; where the issue stands and what is named follow what each one sees", async () => {
    const a = await issue();
    const p1 = await plan(ann, a, "one");
    const p2 = await plan(ann, a, "two");
    const p3 = await plan(ann, a, "both", { mergedFrom: [p1.id, p2.id] });
    // Out of Bob's sight but for one of them.
    await q("UPDATE issue_work SET author_id = ? WHERE id IN (?, ?)", eve.id, p2.id, p3.id);
    expect((await viewOf(bob, a)).state).toBe("inProgress");
    await resolve(eve, a, "i1", p3.id);
    const seen = await viewOf(bob, a);
    expect(seen.items.map((i) => [i.id, i.status, i.covered, i.coveredBy])).toEqual([[p1.id, "approved", true, null]]);
    expect(seen.state).toBe("resolved");
    expect(await row(p1.id)).toMatchObject({ status: "approved", implemented: false });
  });

  it("the questions of a covered plan stay open", async () => {
    const { a, plans } = await standing([]);
    await ann.c.work.update({ id: plans[0].id, questions: { add: [{ text: "Which cache?" }] } });
    await resolve(ann, a, "j1", plans[2].id);
    expect((await viewOf(ann, a)).items.find((i) => i.id === plans[0].id)).toMatchObject({ covered: true, openQuestions: 1 });
  });

  it("the list filters by what it shows: covered apart from approved, page after page", async () => {
    const { a, plans } = await standing([2]);
    const listed = async (status: "covered" | "approved" | "done") => (await listWork(ann.id, { status })).rows.filter((r) => r.issueKey === a.issueKey).map((r) => r.id);
    expect((await listed("covered")).sort()).toEqual([plans[0].id, plans[1].id].sort());
    expect(await listed("approved")).toEqual([]);
    expect(await listed("done")).toContain(plans[2].id);
    expect((await ann.c.work.list({ status: "covered" })).items.every((i) => i.covered)).toBe(true);
  });
});

describe("writing one plan out of several", () => {
  it("into the caller's own plan, its text left out: that plan takes the links and keeps its words", async () => {
    const a = await issue();
    const [mine, his] = [await plan(ann, a, "mine"), await plan(bob, a, "his")];
    const saved = await plan(ann, a, "both, saved by the hook", { pending: true });
    const out = await savePlan(ann.id, a, { mergedFrom: [mine.id, his.id], mergeInto: saved.id }, at(++clock));
    expect(out).toMatchObject({ outcome: "updated", row: { id: saved.id, planText: "both, saved by the hook", status: "approved" } });
    expect(await mergesOf(saved.id)).toEqual([mine.id, his.id].sort());
    expect((await savePlan(ann.id, a, { mergedFrom: [mine.id, his.id], mergeInto: saved.id }, at(++clock))).outcome).toBe("unchanged");
    // The originals stay as their authors left them.
    for (const p of [mine, his]) expect(await row(p.id)).toMatchObject({ status: "approved", superseded_by: null });
  });

  it("into it with other words: rewritten in place", async () => {
    const a = await issue();
    const [mine, his] = [await plan(ann, a, "mine"), await plan(bob, a, "his")];
    const saved = await plan(ann, a, "draft of both");
    const out = await savePlan(ann.id, a, { text: "both, better", mergedFrom: [mine.id, his.id], mergeInto: saved.id }, at(++clock));
    expect(out).toMatchObject({ outcome: "updated", row: { id: saved.id, planText: "both, better" } });
  });

  it("never into one of the plans it brings together, a colleague's, a hidden, a resolved or another issue's one", async () => {
    const a = await issue();
    const [mine, his] = [await plan(ann, a, "mine"), await plan(bob, a, "his")];
    const other = await plan(bob, a, "his other");
    const hidden = await plan(eve, a, "hidden");
    const far = await plan(ann, await issue(), "elsewhere");
    const done = await plan(ann, a, "done already");
    await resolve(ann, a, "k1", done.id);
    const into = (mergeInto: string) => savePlan(ann.id, a, { mergedFrom: [mine.id, his.id], mergeInto }, at(++clock));
    await expect(into(mine.id)).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("mergeInto") });
    await expect(into(other.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(into(hidden.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(into(far.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(into(done.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A plan nobody told them of is refused as one that isn't there.
    await expect(plan(ann, a, "x", { mergedFrom: [mine.id, hidden.id] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("the text may be left out only with mergeInto, and mergeInto comes with the plans it brings together", async () => {
    const a = await issue();
    const mine = await plan(ann, a, "mine");
    const bad = [{ issueKey: a.issueKey }, { issueKey: a.issueKey, mergeInto: mine.id }, { issueKey: a.issueKey, text: "x", mergeInto: mine.id }];
    for (const input of bad) await expect(ann.c.work.savePlan(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("the same plans merged again with corrected words rewrite the caller's own merge while it is open", async () => {
    const a = await issue();
    const [mine, his] = [await plan(ann, a, "mine"), await plan(bob, a, "his")];
    const first = await plan(ann, a, "both", { mergedFrom: [mine.id, his.id] });
    const again = await savePlan(ann.id, a, { text: "both, corrected", mergedFrom: [his.id, mine.id] }, at(++clock));
    expect(again).toMatchObject({ outcome: "updated", row: { id: first.id, planText: "both, corrected" } });
    // Someone else's merge of the same is theirs; a resolved one is history.
    expect((await plan(bob, a, "both, his way", { mergedFrom: [mine.id, his.id] })).id).not.toBe(first.id);
    await resolve(ann, a, "l1", first.id);
    expect((await savePlan(ann.id, a, { text: "both, once more", mergedFrom: [mine.id, his.id] }, at(++clock))).outcome).toBe("created");
  });

  it("no circle, over merges and revisions together", async () => {
    const a = await issue();
    const [p1, p2, p3] = [await plan(ann, a, "1"), await plan(bob, a, "2"), await plan(ann, a, "3")];
    const merged = await plan(ann, a, "1 and 2", { mergedFrom: [p1.id, p2.id] });
    await expect(classify(ann.id, p1.id, { revisionOf: merged.id }, at(++clock))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const revised = await plan(bob, a, "merged, revised");
    await classify(bob.id, revised.id, { revisionOf: merged.id }, at(++clock));
    await expect(savePlan(ann.id, a, { mergedFrom: [revised.id, p3.id], mergeInto: p1.id }, at(++clock))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await mergesOf(p1.id)).toEqual([]);
  });
});

describe("a plan others built on is not rewritten", () => {
  it("merged: the same file with other words is a new plan, its revision", async () => {
    const a = await issue();
    const [mine, his] = [await plan(ann, a, "mine", { sourceId: "file-1" }), await plan(bob, a, "his")];
    await plan(bob, a, "both", { mergedFrom: [mine.id, his.id] });
    const next = await savePlan(ann.id, a, { text: "mine, changed", sourceId: "file-1" }, at(++clock));
    expect(next).toMatchObject({ outcome: "created", row: { relation: "revision", revisionOf: mine.id } });
    expect(await row(mine.id)).toMatchObject({ plan_text: "mine", status: "superseded", superseded_by: next.row.id });
    // That one is nobody's source: from now on the file rewrites it.
    expect(await savePlan(ann.id, a, { text: "mine, changed twice", sourceId: "file-1" }, at(++clock))).toMatchObject({ outcome: "updated", row: { id: next.row.id } });
  });

  it("revised by someone else: the same", async () => {
    const a = await issue();
    const mine = await plan(ann, a, "mine", { sourceId: "file-2" });
    const his = await plan(bob, a, "his take on it");
    expect((await classify(bob.id, his.id, { revisionOf: mine.id }, at(++clock))).effects).toEqual([]);
    expect(await savePlan(ann.id, a, { text: "mine, changed", sourceId: "file-2" }, at(++clock))).toMatchObject({ outcome: "created", row: { relation: "revision", revisionOf: mine.id } });
    expect(await row(his.id)).toMatchObject({ revision_of: mine.id, relation: "revision" });
  });

  it("the plan of the same file is looked for, not the latest of all", async () => {
    const a = await issue();
    const first = await plan(ann, a, "file one", { sourceId: "file-3" });
    await plan(ann, a, "file two", { sourceId: "file-4" });
    expect(await savePlan(ann.id, a, { text: "file one, changed", sourceId: "file-3" }, at(++clock))).toMatchObject({ outcome: "updated", row: { id: first.id } });
  });

  it("superseded by the author's own: a new plan, as before", async () => {
    const a = await issue();
    const first = await plan(ann, a, "file one", { sourceId: "file-5" });
    const second = await plan(ann, a, "file two", { sourceId: "file-6" });
    await classify(ann.id, second.id, { revisionOf: first.id }, at(++clock));
    expect(await savePlan(ann.id, a, { text: "file one, changed", sourceId: "file-5" }, at(++clock))).toMatchObject({ outcome: "created", row: { relation: "unclassified", revisionOf: null } });
    expect(await row(first.id)).toMatchObject({ superseded_by: second.id, plan_text: "file one" });
  });
});

describe("moving and removing: what opens again", () => {
  it("removing the merged plan's resolution opens it and what it covered; only plans the caller sees are named", async () => {
    const a = await issue();
    const [p1, p2] = [await plan(ann, a, "one"), await plan(bob, a, "two")];
    const p3 = await plan(ann, a, "both", { mergedFrom: [p1.id, p2.id] });
    const res = await resolve(ann, a, "m1", p3.id);
    await q("UPDATE issue_work SET author_id = ? WHERE id = ?", eve.id, p2.id);
    const out = await ann.c.work.remove({ id: res.row.id });
    expect(out).toMatchObject({ removed: true });
    expect(out.reopened.map((p) => [p.number, p.authorName])).toEqual([[p1.number, "Ann"], [p3.number, "Ann"]]);
  });

  it("moving a merged plan cuts its links both ways, and a resolved revision removed opens what it revised", async () => {
    const a = await issue();
    const b = await issue();
    const [p1, p2] = [await plan(ann, a, "one"), await plan(bob, a, "two")];
    const p3 = await plan(ann, a, "both", { mergedFrom: [p1.id, p2.id] });
    const p4 = await plan(bob, a, "both and more", { mergedFrom: [p3.id, p2.id] });
    const moved = await ann.c.work.move({ id: p3.id, issueKey: b.issueKey });
    expect(moved).toMatchObject({ issueKey: b.issueKey, mergedFrom: { plans: [], hidden: 0 }, reopened: [] });
    expect(await mergesOf(p3.id)).toEqual([]);
    expect(await mergesOf(p4.id)).toEqual([p2.id]);
    // Ann's own revision removed: her plan is open again.
    const next = await plan(ann, a, "one, revised");
    await classify(ann.id, next.id, { revisionOf: p1.id }, at(++clock));
    expect((await ann.c.work.remove({ id: next.id })).reopened.map((p) => p.id)).toEqual([p1.id]);
  });

  it("a plan moved meanwhile is a conflict, nothing written", async () => {
    // The check itself (two connections: api/work/raceProof.ts): the row read again is on another issue.
    const a = await issue();
    const p = await plan(ann, a, "p");
    await move(ann.id, p.id, await issue(), at(++clock));
    await expect(saveResolution(ann.id, a, { planId: p.id, commits: [] }, at(++clock))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("a plan and the resolutions that close it", () => {
  const resolutionsOn = (a: ReturnType<typeof anchor>) => q("SELECT id FROM issue_work WHERE issue_key = ? AND kind = 'resolution'", a.issueKey);
  const shown = async (who: Who, id: string) => {
    const v = await who.c.work.item({ id });
    return [v.status, v.hasResolution];
  };

  it("refuses to close a colleague's plan its author hasn't approved, writing nothing", async () => {
    const a = await issue();
    const draft = await plan(ann, a, "draft", { pending: true });
    await expect(resolve(bob, a, "r1", draft.id)).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("without the plan") });
    expect(await resolutionsOn(a)).toEqual([]);
    expect(await row(draft.id)).toMatchObject({ status: "pending", implemented: false });
    // As the message says: without the plan it is saved, and the draft stays its author's to remove.
    expect((await resolve(bob, a, "r1")).row.planId).toBeNull();
    await remove(ann.id, draft.id, at(++clock));
    expect(await row(draft.id)).toBeUndefined();
  });

  it("a colleague's approved plan is resolved by naming it, and open again once that resolution is removed", async () => {
    const a = await issue();
    const hers = await plan(ann, a, "approved");
    const r = await resolve(bob, a, "s1", hers.id);
    expect(await row(hers.id)).toMatchObject({ status: "done", implemented: true });
    await expect(remove(ann.id, hers.id, at(++clock))).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const out = await remove(bob.id, r.row.id, at(++clock));
    expect(out.effects).toEqual([expect.objectContaining({ id: hers.id, authorId: ann.id, change: "restored", status: "approved", implemented: false })]);
    expect(out.reopened).toEqual([hers.id]);
    expect(await row(hers.id)).toMatchObject({ status: "approved", implemented: false });
    // Waiting again, so a resolution that names no plan finds it.
    expect((await resolve(ann, a, "s2")).row.planId).toBe(hers.id);
  });

  it("stays done while another resolution covers it, then its author can remove it", async () => {
    const a = await issue();
    const hers = await plan(ann, a, "twice");
    const [mine, his] = [await resolve(ann, a, "t1", hers.id), await resolve(bob, a, "t2", hers.id)];
    expect((await remove(ann.id, mine.row.id, at(++clock))).effects).toEqual([]);
    expect(await row(hers.id)).toMatchObject({ status: "done", implemented: true });
    await remove(bob.id, his.row.id, at(++clock));
    expect(await row(hers.id)).toMatchObject({ status: "approved", implemented: false });
    await remove(ann.id, hers.id, at(++clock));
    expect(await row(hers.id)).toBeUndefined();
  });

  it("opens again when the resolution moves to another issue", async () => {
    const [a, b] = [await issue(), await issue()];
    const hers = await plan(ann, a, "left behind");
    const r = await resolve(bob, a, "u1", hers.id);
    expect((await move(bob.id, r.row.id, b, at(++clock))).row.planId).toBeNull();
    expect(await row(hers.id)).toMatchObject({ status: "approved", implemented: false });
  });

  it("one's own plan resolved before it was approved shows done, and waits for approval again after", async () => {
    const a = await issue();
    const draft = await plan(ann, a, "own draft", { pending: true });
    await ann.c.work.update({ id: draft.id, questions: { add: [{ text: "Which way?" }] } });
    const r = await resolve(ann, a, "v1");
    expect(r.row.planId).toBe(draft.id);
    expect(await shown(ann, draft.id)).toEqual(["done", true]);
    const listed = async (status: "done" | "pending") => (await listWork(ann.id, { status, kinds: ["plan"] })).rows.map((p) => p.id).includes(draft.id);
    expect([await listed("done"), await listed("pending")]).toEqual([true, false]);
    expect((await ann.c.work.answers({ planId: draft.id })).plans).toMatchObject([{ status: "done" }]);
    // Not approved by its author yet: a colleague still can't close it.
    await expect(resolve(bob, a, "v2", draft.id)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await remove(ann.id, r.row.id, at(++clock));
    expect(await shown(ann, draft.id)).toEqual(["pending", false]);
    expect([await listed("done"), await listed("pending")]).toEqual([false, true]);
  });

  it("approved while resolved, it goes back to approved", async () => {
    const a = await issue();
    const draft = await plan(ann, a, "approved later", { pending: true });
    const r = await resolve(ann, a, "w1");
    await plan(ann, a, "approved later");
    expect(await shown(ann, draft.id)).toEqual(["done", true]);
    await remove(ann.id, r.row.id, at(++clock));
    expect(await shown(ann, draft.id)).toEqual(["approved", false]);
  });

  it("a superseded plan stays superseded, and is approved, not done, once nothing supersedes it", async () => {
    const a = await issue();
    const old = await plan(ann, a, "old");
    const r = await resolve(ann, a, "x1", old.id);
    const next = await plan(ann, a, "next");
    await classify(ann.id, next.id, { revisionOf: old.id }, at(++clock));
    await remove(ann.id, r.row.id, at(++clock));
    expect(await row(old.id)).toMatchObject({ status: "superseded", implemented: false });
    await classify(ann.id, next.id, { relation: "new" }, at(++clock));
    expect(await row(old.id)).toMatchObject({ status: "approved", implemented: false });
  });
});

describe("importing beside the app's own links", () => {
  const item = (n: number, o: Record<string, unknown> = {}) => ({ kind: "plan" as const, originalNumber: n, status: "approved" as const, implemented: false, relation: "unclassified" as const, topic: "", tags: [], summary: "", revisionReason: "", planText: `Plan ${n}`, sections: {}, updates: [], commits: [], createdAt: "2026-03-01T10:00:00.000Z", ...o });
  const run = (a: ReturnType<typeof anchor>, ...items: ReturnType<typeof item>[]) => importWork(ann.id, a, { items }, at(++clock));

  it("refuses a revision that closes a circle with a merge already saved, writing nothing", async () => {
    const a = await issue();
    const out = await run(a, item(1), item(2), item(3));
    const [p1, p2, p3] = out.items.map((i) => i.id);
    await savePlan(ann.id, a, { mergedFrom: [p1, p2], mergeInto: p3 }, at(++clock));
    await expect(run(a, item(2, { topic: "changed" }), item(1, { relation: "revision", revisionOfOriginal: 3 }), item(3))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await row(p1)).toMatchObject({ revision_of: null });
    expect(await one("SELECT topic FROM issue_work WHERE id = ?", p2)).toEqual({ topic: "" });
    // And with a revision decided in the app.
    const b = await issue();
    const two = (await run(b, item(1), item(2))).items.map((i) => i.id);
    await classify(ann.id, two[0], { revisionOf: two[1] }, at(++clock));
    await expect(run(b, item(1), item(2, { revisionOfOriginal: 1 }))).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("adds a revision the notes tell, never takes away the one decided in the app", async () => {
    const a = await issue();
    const [p1, p2] = (await run(a, item(1), item(2))).items.map((i) => i.id);
    await classify(ann.id, p2, { revisionOf: p1 }, at(++clock));
    expect(await run(a, item(1), item(2))).toMatchObject({ unchanged: 2, updated: 0 });
    expect(await row(p2)).toMatchObject({ revision_of: p1, relation: "revision" });
    expect(await row(p1)).toMatchObject({ status: "superseded", superseded_by: p2 });
    const b = await issue();
    const [, n2] = (await run(b, item(1), item(2))).items.map((i) => i.id);
    await run(b, item(1), item(2, { relation: "revision", revisionOfOriginal: 1 }));
    expect(await row(n2)).toMatchObject({ relation: "revision", revision_of: expect.any(String) });
  });

  it("does not undo a plan resolved in the app", async () => {
    const a = await issue();
    const [p1] = (await run(a, item(1))).items.map((i) => i.id);
    await resolve(ann, a, "n1", p1);
    expect(await run(a, item(1))).toMatchObject({ unchanged: 1 });
    expect(await row(p1)).toMatchObject({ status: "done", implemented: true });
  });

  it("opens a plan again when the notes take its resolution away", async () => {
    const a = await issue();
    const resolution = (o: Record<string, unknown> = {}) => ({ kind: "resolution" as const, originalNumber: 1, status: "done" as const, implemented: true, relation: "new" as const, revisionReason: "", planText: "", topic: "", tags: [], summary: "", sections: {}, updates: [], commits: [], createdAt: "2026-03-02T10:00:00.000Z", ...o });
    const notes = (...items: Parameters<typeof importWork>[2]["items"]) => importWork(ann.id, a, { items }, at(++clock));
    const [p1, p2] = (await notes(item(1), item(2), resolution({ planOriginal: 1 }))).items.map((i) => i.id);
    // More commits told in the app: the plan is done.
    await resolve(ann, a, "o1", p1);
    expect(await row(p1)).toMatchObject({ status: "done", implemented: true });
    // The notes say it was the other plan, naming the first or not.
    await notes(item(2), resolution({ planOriginal: 2 }));
    expect(await row(p1)).toMatchObject({ status: "approved", implemented: false });
    await resolve(ann, a, "o2", p2);
    await notes(item(1), item(2), resolution({ planOriginal: 1 }));
    expect(await row(p2)).toMatchObject({ status: "approved", implemented: false });
  });

  it("skips other words for a plan merged, or revised by someone else, and says so", async () => {
    const a = await issue();
    const [p1, p2] = (await run(a, item(1), item(2))).items.map((i) => i.id);
    const his = await plan(bob, a, "his");
    await plan(bob, a, "both", { mergedFrom: [p1, his.id] });
    const rev = await plan(bob, a, "his take on 2");
    await classify(bob.id, rev.id, { revisionOf: p2 }, at(++clock));
    const out = await run(a, item(1, { planText: "changed" }), item(2, { planText: "changed" }));
    expect(out.skippedItems).toEqual([
      { kind: "plan", originalNumber: 1, reason: "merged" },
      { kind: "plan", originalNumber: 2, reason: "revised" },
    ]);
    expect(await row(p2)).toMatchObject({ plan_text: "Plan 2" });
  });
});
