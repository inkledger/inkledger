// Issue work's rules (api/work/store.ts): the pure helpers, and saving plans and resolutions on a
// real database (PGlite) with the time handed in.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { questionState, WORK_QUESTIONS_MAX, WORK_TEXT_MAX } from "@contracts/work";

process.env.DATABASE_URL = ":memory:";

const { anchor, at, connect, hold, one, person, q, team } = await import("./testFixtures");
const store = await import("./store");
const { normalize, hashOf, validTags, issueState, mergeCommits, savePlan, saveResolution, classify, update, move, remove, numbering, NUMBER_ATTEMPTS, answerQuestion } = store;
const { answerIn, forgetPerson, keepOpenIn, mergeImported, parseQuestions } = await import("./questions");

type Plan = { id: string; number: number; status: string; relation: string; implemented: boolean; superseded_by: string | null; revision_of: string | null; topic: string; plan_text: string; author_id: number | null };
const row = (id: string) => one<Plan>("SELECT * FROM issue_work WHERE id = ?", id);

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("normalising plan text", () => {
  it("makes line ends LF, drops trailing spaces and trailing blank lines, and nothing else", () => {
    expect(normalize("a  \r\n\tb\t\r\n\r\n\n")).toBe("a\n\tb");
    expect(normalize("  keep leading\n\nmiddle blank kept\n")).toBe("  keep leading\n\nmiddle blank kept");
  });

  it("hashes the normalised text: the same plan from Windows or with stray spaces hashes the same", () => {
    expect(hashOf("plan\r\nstep  \n\n")).toBe(hashOf("plan\nstep"));
    expect(hashOf("plan\nstep")).not.toBe(hashOf("plan\nstep 2"));
    expect(hashOf("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("tags, commits and an issue's state", () => {
  it("takes at most three lowercase tags of letters, digits and dashes", () => {
    expect(validTags(["perf", "db-2", "x"])).toBe(true);
    expect(validTags(["a", "b", "c", "d"])).toBe(false);
    expect(validTags(["Perf"])).toBe(false);
    expect(validTags(["with space"])).toBe(false);
    expect(validTags([""])).toBe(false);
  });

  it("merges commits by hash, saying which were new", () => {
    const c = (hash: string) => ({ hash, repo: "app", date: "2026-11-02", subject: hash });
    expect(mergeCommits([c("a1")], [c("a1"), c("b2"), c("b2")])).toEqual({ merged: [c("a1"), c("b2")], added: [c("b2")] });
  });

  it("is computed from the rows by their links, as the vault's hub: none, in progress, resolved, reopened", () => {
    // Every row created at once (an import): dates play no part.
    const plan = (n: number, o: { relation?: string; status?: string } = {}) => ({ id: `p${n}`, kind: "plan", relation: o.relation ?? "new", status: o.status ?? "approved", planId: null, createdAt: at(1) });
    const resolution = (n: number, of: number | null) => ({ id: `r${n}`, kind: "resolution", relation: "new", status: "done", planId: of === null ? null : `p${of}`, createdAt: at(1) });
    expect(issueState([])).toBe("none");
    expect(issueState([plan(1)])).toBe("inProgress");
    expect(issueState([plan(1, { status: "done" }), resolution(1, 1)])).toBe("resolved");
    // A resolved plan, then a pending revision of it (as a real issue had it): reopened, whatever the dates.
    expect(issueState([plan(1, { status: "superseded" }), resolution(1, 1), plan(2, { relation: "revision", status: "pending" })])).toBe("reopened");
    expect(issueState([resolution(1, 1), plan(1, { status: "done" }), plan(2, { relation: "revision" })])).toBe("reopened");
    // A revision with no resolution at all: reopened too (the vault's "riaperta").
    expect(issueState([plan(1, { status: "superseded" }), plan(2, { relation: "revision" })])).toBe("reopened");
    // The revision resolved: resolved; a superseded plan is never open.
    expect(issueState([plan(1, { status: "superseded" }), plan(2, { relation: "revision", status: "done" }), resolution(2, 2)])).toBe("resolved");
    // An open plan that isn't a revision: in progress, even beside a resolution.
    expect(issueState([plan(1, { status: "done" }), resolution(1, 1), plan(2, { relation: "unclassified" })])).toBe("inProgress");
    // A planless resolution resolves no plan, but alone it is resolved.
    expect(issueState([plan(1, { relation: "revision" }), resolution(2, null)])).toBe("reopened");
    expect(issueState([resolution(1, null)])).toBe("resolved");
    // A resolution the caller can't see still resolves its plan.
    expect(issueState([plan(1, { status: "done" })], new Set(["p1"]))).toBe("resolved");
  });

  it("refuses text past the limit with its own error", async () => {
    const me = await person("Long");
    await expect(savePlan(me.id, anchor("APP-90"), { text: "x".repeat(WORK_TEXT_MAX + 1) })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("characters") });
    await expect(savePlan(me.id, anchor("APP-90"), { text: "x".repeat(WORK_TEXT_MAX) })).resolves.toMatchObject({ outcome: "created" });
  });
});

describe("saving a plan", () => {
  it("is created, then unchanged for the same text, then a new number for other text", async () => {
    const me = await person("Author");
    const a = anchor("APP-1");
    const first = await savePlan(me.id, a, { text: "Step 1\nStep 2", session: { id: "s1", title: "Fix", project: "app" } }, at(1));
    expect(first.outcome).toBe("created");
    expect(first.row).toMatchObject({ number: 1, relation: "new", status: "approved", sessionId: "s1", authorId: me.id });
    const again = await savePlan(me.id, a, { text: "Step 1  \r\nStep 2\r\n\r\n" }, at(2));
    expect(again).toMatchObject({ outcome: "unchanged", row: { id: first.row.id } });
    const second = await savePlan(me.id, a, { text: "Step 1\nStep 2\nStep 3" }, at(3));
    expect(second.row).toMatchObject({ number: 2, relation: "unclassified" });
    expect(second.outcome).toBe("created");
  });

  it("a pending plan saved again not pending is approved (updated), its session refreshed", async () => {
    const me = await person("Pending");
    const a = anchor("APP-2");
    const p = await savePlan(me.id, a, { text: "Draft", pending: true, session: { id: "old" } }, at(1));
    expect(p.row.status).toBe("pending");
    expect((await savePlan(me.id, a, { text: "Draft", pending: true }, at(2))).outcome).toBe("unchanged");
    const approved = await savePlan(me.id, a, { text: "Draft", session: { id: "new", title: "Later" } }, at(3));
    expect(approved).toMatchObject({ outcome: "updated", row: { id: p.row.id, status: "approved", sessionId: "new", sessionTitle: "Later" } });
  });

  it("the same source as the author's latest unresolved plan rewrites it, keeping its words around", async () => {
    const me = await person("Source");
    const a = anchor("APP-3");
    const p = await savePlan(me.id, a, { text: "v1", sourceId: "plan-file-1" }, at(1));
    await update(me.id, p.row.id, { topic: "Export speed", tags: ["perf"], summary: "Faster export" }, at(2));
    const rewritten = await savePlan(me.id, a, { text: "v2", sourceId: "plan-file-1" }, at(3));
    expect(rewritten.outcome).toBe("updated");
    expect(rewritten.row).toMatchObject({ id: p.row.id, number: 1, planText: "v2", hash: hashOf("v2"), topic: "Export speed", tags: '["perf"]', summary: "Faster export" });
    // Once resolved, the same source starts a new plan.
    await saveResolution(me.id, a, { commits: [] }, at(4));
    const next = await savePlan(me.id, a, { text: "v3", sourceId: "plan-file-1" }, at(5));
    expect(next).toMatchObject({ outcome: "created", row: { number: 2 } });
  });

  it("the same text by another author is a new plan of theirs, the first author's row untouched", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    const a = anchor("APP-4");
    const mine = await savePlan(ann.id, a, { text: "Shared idea", sourceId: "x" }, at(1));
    const before = await row(mine.row.id);
    const theirs = await savePlan(bob.id, a, { text: "Shared idea", sourceId: "x" }, at(2));
    expect(theirs.outcome).toBe("created");
    expect(theirs.row).toMatchObject({ number: 2, authorId: bob.id, relation: "unclassified" });
    expect(await row(mine.row.id)).toEqual(before);
  });

  it("is one plan when the same text is saved twice at the same moment", async () => {
    const me = await person("Twice");
    const a = anchor("APP-7");
    const saved = await Promise.all([savePlan(me.id, a, { text: "same plan" }, at(1)), savePlan(me.id, a, { text: "same plan" }, at(1))]);
    expect(saved.map((s) => s.outcome).sort()).toEqual(["created", "unchanged"]);
    expect(saved[0].row.id).toBe(saved[1].row.id);
    expect(await q("SELECT number FROM issue_work WHERE author_id = ?", me.id)).toEqual([{ number: 1 }]);
  });

  it("takes the next number when another save took the one it read (retried in a new transaction)", async () => {
    const me = await person("Race");
    const a = anchor("APP-5");
    await savePlan(me.id, a, { text: "one" }, at(1));
    // The number read is already taken (as when another save won the race): the insert fails, the retry reads again.
    const next = numbering.next.bind(numbering);
    const spy = vi.spyOn(numbering, "next").mockImplementationOnce(async () => 1);
    const out = await savePlan(me.id, a, { text: "two" }, at(2));
    expect(out.row.number).toBe(2);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    expect(await next((await import("../queries/connection")).getDb(), a, "plan")).toBe(3);
  });

  it("gives up after a few taken numbers with a conflict, writing nothing", async () => {
    const me = await person("Stuck");
    const a = anchor("APP-6");
    await savePlan(me.id, a, { text: "one" }, at(1));
    const spy = vi.spyOn(numbering, "next").mockResolvedValue(1);
    await expect(savePlan(me.id, a, { text: "two" }, at(2))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(spy).toHaveBeenCalledTimes(NUMBER_ATTEMPTS);
    expect(await q("SELECT number FROM issue_work WHERE issue_key = 'APP-6'")).toEqual([{ number: 1 }]);
  });
});

describe("saving a resolution", () => {
  const c = (hash: string) => ({ hash, repo: "app", date: "2026-11-02", subject: "fix " + hash });

  it("keeps the commits of two saves made at the same time (no lost update)", async () => {
    const me = await person("Twice");
    const a = anchor("APP-111");
    await savePlan(me.id, a, { text: "plan" }, at(1));
    await saveResolution(me.id, a, { commits: [c("aaa1")] }, at(2));
    await Promise.all([saveResolution(me.id, a, { commits: [c("aaa1"), c("bbb2")] }, at(3)), saveResolution(me.id, a, { commits: [c("aaa1"), c("ccc3")] }, at(4))]);
    const r = await one<{ commits: string; updates: string }>("SELECT commits, updates FROM issue_work WHERE issue_key = 'APP-111' AND kind = 'resolution'");
    expect((JSON.parse(r.commits) as { hash: string }[]).map((x) => x.hash).sort()).toEqual(["aaa1", "bbb2", "ccc3"]);
    const added = (JSON.parse(r.updates) as { commits: { hash: string }[] }[]).flatMap((u) => u.commits.map((x) => x.hash)).sort();
    expect(added).toEqual(["bbb2", "ccc3"]);
  });

  it("makes one resolution of two first saves at the same time", async () => {
    const me = await person("First");
    const a = anchor("APP-112");
    await savePlan(me.id, a, { text: "plan" }, at(1));
    const outs = await Promise.all([saveResolution(me.id, a, { commits: [c("bbb2")] }, at(2)), saveResolution(me.id, a, { commits: [c("ccc3")] }, at(3))]);
    expect(await q("SELECT number FROM issue_work WHERE issue_key = 'APP-112' AND kind = 'resolution'")).toHaveLength(1);
    expect(outs.map((o) => o.outcome).sort()).toEqual(["created", "updated"]);
    const r = await one<{ commits: string }>("SELECT commits FROM issue_work WHERE issue_key = 'APP-112' AND kind = 'resolution'");
    expect((JSON.parse(r.commits) as { hash: string }[]).map((x) => x.hash).sort()).toEqual(["bbb2", "ccc3"]);
  });

  it("is created for the latest plan, which becomes done; the same commits are unchanged; new ones an update", async () => {
    const me = await person("Resolver");
    const a = anchor("APP-10");
    const p1 = await savePlan(me.id, a, { text: "first" }, at(1));
    const p2 = await savePlan(me.id, a, { text: "second" }, at(2));
    const r = await saveResolution(me.id, a, { commits: [c("aaa1")], sections: { problem: "Slow", cause: "N+1" } }, at(3));
    expect(r.outcome).toBe("created");
    expect(r.row).toMatchObject({ kind: "resolution", number: 1, status: "done", planId: p2.row.id });
    expect(await row(p2.row.id)).toMatchObject({ status: "done", implemented: true });
    expect(await row(p1.row.id)).toMatchObject({ status: "approved", implemented: false });
    expect(await saveResolution(me.id, a, { commits: [c("aaa1")] }, at(4))).toMatchObject({ outcome: "unchanged", row: { id: r.row.id } });
    const more = await saveResolution(me.id, a, { commits: [c("aaa1"), c("bbb2")] }, at(5));
    expect(more.outcome).toBe("updated");
    expect(JSON.parse(more.row.commits)).toEqual([c("aaa1"), c("bbb2")]);
    expect(JSON.parse(more.row.updates)).toEqual([{ date: at(5).toISOString(), text: "", commits: [c("bbb2")] }]);
    expect(JSON.parse(more.row.sections)).toEqual({ problem: "Slow", cause: "N+1" });
  });

  it("of a given plan; with no plan at all, the author's last planless resolution is reused", async () => {
    const me = await person("Planless");
    const a = anchor("APP-11");
    const first = await saveResolution(me.id, a, { commits: [c("ccc1")] }, at(1));
    expect(first).toMatchObject({ outcome: "created", row: { planId: null, number: 1 } });
    const again = await saveResolution(me.id, a, { commits: [c("ddd2")] }, at(2));
    expect(again).toMatchObject({ outcome: "updated", row: { id: first.row.id } });
    const plan = await savePlan(me.id, a, { text: "later plan" }, at(3));
    const of = await saveResolution(me.id, a, { planId: plan.row.id, commits: [] }, at(4));
    expect(of).toMatchObject({ outcome: "created", row: { planId: plan.row.id, number: 2 } });
  });

  it("refuses a plan of another issue", async () => {
    const me = await person("Elsewhere");
    const p = await savePlan(me.id, anchor("APP-112"), { text: "there" }, at(1));
    await expect(saveResolution(me.id, anchor("APP-13"), { planId: p.row.id, commits: [] }, at(2))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("classifying, editing, moving, removing", () => {
  it("a revision supersedes a plan of its author's own (implemented kept), a teammate's stays as it is; saying it again undoes the link", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    const conns = [await connect(ann.id), await connect(bob.id)];
    await hold(ann.id, conns[0], "APP-20");
    await hold(bob.id, conns[1], "APP-20");
    await team("Both", ann.id, bob.id);
    const a = anchor("APP-20");
    const old = await savePlan(ann.id, a, { text: "old way" }, at(1));
    await saveResolution(ann.id, a, { commits: [] }, at(2));
    const other = await savePlan(ann.id, a, { text: "other way" }, at(3));
    const his = await savePlan(bob.id, a, { text: "Bob's way" }, at(3));
    const rev = await savePlan(ann.id, a, { text: "new way" }, at(4));

    // A teammate's: linked only, nothing of theirs changes.
    const theirs = await row(his.row.id);
    expect(await classify(ann.id, rev.row.id, { revisionOf: his.row.id }, at(4))).toMatchObject({ row: { relation: "revision", revisionOf: his.row.id }, effects: [] });
    expect(await row(his.row.id)).toEqual(theirs);

    const out = await classify(ann.id, rev.row.id, { revisionOf: old.row.id }, at(5));
    expect(out.row).toMatchObject({ relation: "revision", revisionOf: old.row.id });
    expect(out.effects).toEqual([expect.objectContaining({ id: old.row.id, authorId: ann.id, status: "superseded", implemented: true })]);
    expect(await row(old.row.id)).toMatchObject({ status: "superseded", implemented: true, superseded_by: rev.row.id });

    // Now a revision of the other plan: the first is done again (it was implemented), the other superseded.
    await classify(ann.id, rev.row.id, { revisionOf: other.row.id }, at(6));
    expect(await row(old.row.id)).toMatchObject({ status: "done", implemented: true, superseded_by: null });
    expect(await row(other.row.id)).toMatchObject({ status: "superseded", superseded_by: rev.row.id });

    // New after all: nothing superseded, the other plan approved again.
    expect((await classify(ann.id, rev.row.id, { relation: "new" }, at(7))).row).toMatchObject({ relation: "new", revisionOf: null });
    expect(await row(other.row.id)).toMatchObject({ status: "approved", superseded_by: null });
  });

  it("refuses a revision of itself, of a resolution, or of another issue's plan", async () => {
    const me = await person("Odd");
    const p = await savePlan(me.id, anchor("APP-21"), { text: "p" }, at(1));
    const r = await saveResolution(me.id, anchor("APP-21"), { commits: [] }, at(2));
    const far = await savePlan(me.id, anchor("APP-22"), { text: "far" }, at(3));
    for (const revisionOf of [p.row.id, r.row.id, far.row.id]) await expect(classify(me.id, p.row.id, { revisionOf }, at(4))).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses a revision that would close a circle, however long, and leaves the plans as they were", async () => {
    const me = await person("Circle");
    const a = anchor("APP-23");
    const [first, second, third] = [await savePlan(me.id, a, { text: "1" }, at(1)), await savePlan(me.id, a, { text: "2" }, at(2)), await savePlan(me.id, a, { text: "3" }, at(3))].map((s) => s.row.id);
    await classify(me.id, first, { revisionOf: second }, at(4));
    await classify(me.id, second, { revisionOf: third }, at(5));
    await expect(classify(me.id, third, { revisionOf: first }, at(6))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await row(first)).toMatchObject({ status: "approved", superseded_by: null });
    expect(await row(third)).toMatchObject({ status: "superseded", revision_of: null });
  });

  it("validates tags on an edit and keeps the plan text", async () => {
    const me = await person("Tags");
    const p = await savePlan(me.id, anchor("APP-23"), { text: "keep me" }, at(1));
    await expect(update(me.id, p.row.id, { tags: ["a", "b", "c", "d"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(update(me.id, p.row.id, { tags: ["Upper"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const ok = await update(me.id, p.row.id, { tags: ["db", "perf-2"], revisionReason: "slow" }, at(2));
    expect(ok.fields.sort()).toEqual(["revisionReason", "tags"]);
    expect(ok.row).toMatchObject({ tags: '["db","perf-2"]', planText: "keep me" });
    expect((await update(me.id, p.row.id, { tags: ["db", "perf-2"] }, at(3))).fields).toEqual([]);
  });

  it("a move renumbers in the target and cuts the links; a removal restores what it superseded", async () => {
    const me = await person("Mover");
    const a = anchor("APP-24");
    const b = anchor("APP-25");
    await savePlan(me.id, b, { text: "already there" }, at(1));
    const base = await savePlan(me.id, a, { text: "base" }, at(2));
    const rev = await savePlan(me.id, a, { text: "rev" }, at(3));
    await classify(me.id, rev.row.id, { revisionOf: base.row.id }, at(4));
    const moved = await move(me.id, rev.row.id, b, at(5));
    expect(moved.row).toMatchObject({ issueKey: "APP-25", remoteId: "r-APP-25", number: 2, relation: "unclassified", revisionOf: null });
    expect(moved.effects).toEqual([expect.objectContaining({ id: base.row.id, change: "restored", status: "approved" })]);
    expect(await row(base.row.id)).toMatchObject({ status: "approved", superseded_by: null });

    const again = await savePlan(me.id, a, { text: "rev 2" }, at(6));
    await classify(me.id, again.row.id, { revisionOf: base.row.id }, at(7));
    await remove(me.id, again.row.id, at(8));
    expect(await q("SELECT id FROM issue_work WHERE id = ?", again.row.id)).toEqual([]);
    expect(await row(base.row.id)).toMatchObject({ status: "approved", superseded_by: null });
  });
});

describe("open questions", () => {
  /** Ann's plan on an issue she, her teammate Bob and the outsider Eve (no shared team) all hold. */
  async function setup(key: string) {
    const ann = await person("Ann");
    const bob = await person("Bob");
    const eve = await person("Eve");
    await team("Core", ann.id, bob.id);
    for (const who of [ann, bob, eve]) await hold(who.id, await connect(who.id), key);
    const plan = await savePlan(ann.id, anchor(key), { text: "Plan with questions" }, at(1));
    return { ann, bob, eve, id: plan.row.id };
  }
  const stored = async (id: string) => parseQuestions((await one<{ questions: string }>("SELECT questions FROM issue_work WHERE id = ?", id)).questions);

  it("are added and removed by the row's author only; the same text again changes nothing", async () => {
    const { ann, bob, eve, id } = await setup("APP-40");
    const added = await update(ann.id, id, { questions: { add: [{ text: " Which cache? " }, { text: "Keep the old export?" }, { text: "Which cache?" }] } }, at(2));
    expect(added.fields).toEqual(["questions"]);
    const qs = await stored(id);
    expect(qs).toEqual([
      { id: expect.stringMatching(/^[A-Za-z0-9_-]{8}$/), text: "Which cache?", askedBy: ann.id, askedAt: at(2).getTime(), answer: null, answeredBy: null, answeredAt: null },
      expect.objectContaining({ text: "Keep the old export?", askedBy: ann.id }),
    ]);
    expect((await update(ann.id, id, { questions: { add: [{ text: "Which cache?" }], remove: ["not-there"] } }, at(3))).fields).toEqual([]);
    await expect(update(bob.id, id, { questions: { add: [{ text: "Mine?" }] } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(update(bob.id, id, { questions: { remove: [qs[0].id] } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(update(eve.id, id, { questions: { remove: [qs[0].id] } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const removed = await update(ann.id, id, { questions: { remove: [qs[0].id] } }, at(4));
    expect(removed.fields).toEqual(["questions"]);
    expect((await stored(id)).map((q) => q.text)).toEqual(["Keep the old export?"]);
  });

  it("are at most WORK_QUESTIONS_MAX on a row", async () => {
    const { ann, id } = await setup("APP-41");
    const many = Array.from({ length: WORK_QUESTIONS_MAX }, (_, i) => ({ text: `Question ${i}` }));
    await update(ann.id, id, { questions: { add: many } }, at(2));
    await expect(update(ann.id, id, { questions: { add: [{ text: "One more" }] } }, at(3))).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining(String(WORK_QUESTIONS_MAX)) });
    expect(await stored(id)).toHaveLength(WORK_QUESTIONS_MAX);
  });

  it("are answered by a teammate who sees the row, opened again with null; an outsider finds nothing", async () => {
    const { ann, bob, eve, id } = await setup("APP-42");
    await update(ann.id, id, { questions: { add: [{ text: "Which cache?" }] } }, at(2));
    const [q1] = await stored(id);
    const answered = await answerQuestion(bob.id, id, q1.id, " Redis ", at(3));
    expect(answered).toMatchObject({ outcome: "updated", answered: true });
    expect(answered.row.updatedAt).toEqual(at(3));
    expect(await stored(id)).toEqual([{ ...q1, answer: "Redis", answeredBy: bob.id, answeredAt: at(3).getTime() }]);
    expect((await answerQuestion(bob.id, id, q1.id, "Redis", at(4))).outcome).toBe("unchanged");
    await expect(answerQuestion(eve.id, id, q1.id, "Mine")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(answerQuestion(bob.id, id, "gone", "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Answered without words is answered; null opens it again.
    expect((await answerQuestion(ann.id, id, q1.id, "", at(5))).outcome).toBe("updated");
    expect((await stored(id))[0]).toMatchObject({ answer: "", answeredBy: ann.id, answeredAt: at(5).getTime() });
    expect(await answerQuestion(bob.id, id, q1.id, null, at(6))).toMatchObject({ outcome: "updated", answered: false });
    expect((await stored(id))[0]).toMatchObject({ answer: null, answeredBy: null, answeredAt: null });
    expect((await answerQuestion(bob.id, id, q1.id, null, at(7))).outcome).toBe("unchanged");
  });

  it("an import merges by text: ids, askers and answers given since are kept", () => {
    let n = 0;
    const next = () => `q${++n}`;
    const first = mergeImported([], [{ text: "Which cache?" }, { text: "Old export?", answer: "Drop it" }], 1, 10, at(1), next);
    expect(first).toEqual([
      { id: "q1", text: "Which cache?", askedBy: 1, askedAt: 10, answer: null, answeredBy: null, answeredAt: null },
      { id: "q2", text: "Old export?", askedBy: 1, askedAt: 10, answer: "Drop it", answeredBy: 1, answeredAt: at(1).getTime() },
    ]);
    expect(mergeImported(first, [{ text: "Which cache?" }, { text: "Old export?", answer: "Drop it" }], 1, 10, at(2), next)).toEqual(first);
    // An answer given in inkledger since stays; an imported one only fills an open question.
    const answeredHere = [{ ...first[0], answer: "Redis", answeredBy: 2, answeredAt: 99 }, first[1]];
    expect(mergeImported(answeredHere, [{ text: "Which cache?", answer: "Memcached" }], 1, 10, at(3), next)).toEqual(answeredHere);
    expect(mergeImported(first, [{ text: "Which cache?", answer: "Memcached" }], 1, 10, at(3), next)[0]).toMatchObject({ id: "q1", answer: "Memcached", answeredBy: 1 });
  });

  it("forget an erased person's id, asker or answerer, and keep the words", () => {
    const qs = [
      { id: "a", text: "Mine", askedBy: 1, askedAt: 1, answer: "Theirs", answeredBy: 2, answeredAt: 2 },
      { id: "b", text: "Theirs", askedBy: 2, askedAt: 1, answer: "Mine", answeredBy: 1, answeredAt: 2 },
    ];
    expect(forgetPerson(qs, 1)).toEqual([
      { ...qs[0], askedBy: null },
      { ...qs[1], answeredBy: null },
    ]);
    expect(parseQuestions('[{"id":"x"},"junk"]')).toEqual([]);
    expect(parseQuestions("not json")).toEqual([]);
  });
});

describe("a question's state", () => {
  const base = { id: "q1", text: "Which cache?", askedBy: 1, askedAt: 0, answer: null, answeredBy: null, answeredAt: null };

  it("follows the truth table: answered whatever else, open without a resolution or kept open, else closed", () => {
    const answered = { ...base, answer: "Redis", answeredBy: 2, answeredAt: 5 };
    expect([true, false].flatMap((resolved) => [answered, { ...answered, keepOpen: true }].map((q) => questionState(q, resolved)))).toEqual(["answered", "answered", "answered", "answered"]);
    expect(questionState(base, false)).toBe("open");
    expect(questionState({ ...base, keepOpen: true }, false)).toBe("open");
    expect(questionState({ ...base, keepOpen: true }, true)).toBe("open");
    expect(questionState(base, true)).toBe("closedByResolution");
    expect(questionState({ ...base, keepOpen: false }, true)).toBe("closedByResolution");
  });

  it("keepOpen is read only as a boolean, written only as true; answering drops it, opening again on a resolved plan sets it", () => {
    expect(parseQuestions(JSON.stringify([{ ...base, keepOpen: "yes" }, { ...base, id: "q2", keepOpen: true }]))).toEqual([{ ...base, id: "q2", keepOpen: true }]);
    const kept = keepOpenIn([base, { ...base, id: "q2" }], ["q2"]);
    expect(kept).toEqual({ changed: true, questions: [base, { ...base, id: "q2", keepOpen: true }] });
    expect(keepOpenIn(kept.questions, ["q2"]).changed).toBe(false);
    expect(keepOpenIn(kept.questions, []).questions.some((q) => "keepOpen" in q)).toBe(false);
    expect(() => keepOpenIn([base], ["q9"])).toThrow(/q9/);
    const answered = answerIn([{ ...base, keepOpen: true }], "q1", "Redis", 2, at(1));
    expect(answered?.questions[0]).not.toHaveProperty("keepOpen");
    expect(answerIn([base], "q1", null, 2, at(1), true)).toEqual({ changed: true, questions: [{ ...base, keepOpen: true }] });
    expect(answerIn([base], "q1", null, 2, at(1), false)?.changed).toBe(false);
    expect(mergeImported([{ ...base, keepOpen: true }], [{ text: "Which cache?" }], 1, 0, at(1))).toEqual([{ ...base, keepOpen: true }]);
    expect(mergeImported([{ ...base, keepOpen: true }], [{ text: "Which cache?", answer: "Redis" }], 1, 0, at(1))[0]).not.toHaveProperty("keepOpen");
  });
});
