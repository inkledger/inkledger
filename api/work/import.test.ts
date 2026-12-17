// Importing issue work (api/work/import.ts): idempotent per (issue, kind, author, original number),
// links resolved through original numbers, creation times kept, numbers kept when free, and an
// issue the caller can't name exactly refused whole.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, OTHER_BASE, person, q, team } = await import("./testFixtures");
const { placeNumbers } = await import("./import");

type Who = Awaited<ReturnType<typeof person>>;
let ann: Who, bob: Who;

const plan = (n: number, o: Record<string, unknown> = {}) => ({ kind: "plan" as const, originalNumber: n, status: "approved" as const, planText: `Plan ${n}\n`, createdAt: `2026-03-0${n}T10:00:00.000Z`, ...o });
const VAULT = {
  issueKey: "IMP-1",
  issue: { description: "Exports fail on large months", related: ["IMP-2"], verified: true },
  items: [
    plan(1, { status: "superseded", relation: "new", topic: "Export", tags: ["perf"], session: { id: "s-1", title: "First try", project: "app", sourceId: "vault-1" } }),
    plan(2, { status: "done", implemented: true, relation: "revision", revisionOfOriginal: 1, revisionReason: "Too slow" }),
    { kind: "resolution" as const, originalNumber: 1, status: "done" as const, planOriginal: 2, sections: { problem: "Slow", changes: "Batched" }, commits: [{ hash: "abc1234", repo: "app", date: "2026-03-03", subject: "batch export" }], createdAt: "2026-03-03T18:00:00.000Z" },
  ],
};

type Row = { id: string; kind: string; number: number; original_number: number; status: string; revision_of: string | null; superseded_by: string | null; plan_id: string | null; created_at: number; updated_at: number; hash: string | null };
const rows = (key: string) => q<Row>("SELECT id, kind, number, original_number, status, revision_of, superseded_by, plan_id, created_at, updated_at, hash FROM issue_work WHERE issue_key = ? ORDER BY kind, number", key);

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  await team("Core", ann.id, bob.id);
  for (const who of [ann, bob]) {
    const conn = await connect(who.id);
    for (const key of ["IMP-1", "IMP-2", "IMP-3", "IMP-4"]) await hold(who.id, conn, key);
  }
});

describe("importing issue work", () => {
  it("creates every item with its creation time, links resolved through original numbers", async () => {
    const out = await ann.c.work.import(VAULT);
    expect(out).toMatchObject({ issueKey: "IMP-1", created: 3, updated: 0, unchanged: 0, issue: "created" });
    const [p1, p2, r1] = await rows("IMP-1").then((r) => [r.find((x) => x.kind === "plan" && x.original_number === 1)!, r.find((x) => x.kind === "plan" && x.original_number === 2)!, r.find((x) => x.kind === "resolution")!]);
    expect([p1.number, p2.number, r1.number]).toEqual([1, 2, 1]);
    expect(p2.revision_of).toBe(p1.id);
    expect(p1.superseded_by).toBe(p2.id);
    expect(r1.plan_id).toBe(p2.id);
    expect(new Date(Number(p1.created_at)).toISOString()).toBe("2026-03-01T10:00:00.000Z");
    expect(new Date(Number(r1.created_at)).toISOString()).toBe("2026-03-03T18:00:00.000Z");
    const view = await ann.c.work.issue({ issueKey: "IMP-1" });
    expect(view.info).toMatchObject({ description: "Exports fail on large months", related: ["IMP-2"] });
    expect(view.info.verifiedAt).not.toBeNull();
    expect(view.items.find((i) => i.originalNumber === 1 && i.kind === "plan")?.session).toEqual({ id: "s-1", title: "First try", project: "app", repo: null, sourceId: "vault-1" });
    // A teammate sees the rows, never the session.
    const seen = await bob.c.work.issue({ issueKey: "IMP-1" });
    expect(seen.items).toHaveLength(3);
    expect(seen.items.every((i) => i.session === null)).toBe(true);
  });

  it("a second import of the same items changes nothing", async () => {
    const before = await rows("IMP-1");
    const out = await ann.c.work.import(VAULT);
    expect(out).toMatchObject({ created: 0, updated: 0, unchanged: 3, issue: "unchanged" });
    expect(out.items.map((i) => i.outcome)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(await rows("IMP-1")).toEqual(before);
  });

  it("the same plan saved later by the author is unchanged, not a new plan", async () => {
    expect(await ann.c.work.savePlan({ issueKey: "IMP-1", text: "Plan 2" })).toMatchObject({ outcome: "unchanged", item: { originalNumber: 2 } });
  });

  it("an item whose content differs is updated in place, the others stay", async () => {
    const items = VAULT.items.map((i) => (i.kind === "plan" && i.originalNumber === 2 ? { ...i, topic: "Export, batched" } : i));
    const out = await ann.c.work.import({ ...VAULT, items });
    expect(out.items.map((i) => [i.kind, i.originalNumber, i.outcome])).toEqual([
      ["plan", 1, "unchanged"],
      ["plan", 2, "updated"],
      ["resolution", 1, "unchanged"],
    ]);
    expect((await rows("IMP-1")).filter((r) => r.kind === "plan")).toHaveLength(2);
  });

  it("keeps an original number when it is free on the issue, else takes the next", async () => {
    await bob.c.work.savePlan({ issueKey: "IMP-2", text: "Bob's first" });
    const out = await ann.c.work.import({ issueKey: "IMP-2", items: [plan(1), plan(3)] });
    expect(out.items.map((i) => [i.originalNumber, i.number])).toEqual([
      [1, 4],
      [3, 3],
    ]);
    expect(placeNumbers(new Map([["plan", new Set([1, 2])]]), [{ kind: "plan", originalNumber: 2 }, { kind: "plan", originalNumber: 5 }, { kind: "resolution", originalNumber: 1 }])).toEqual([6, 5, 1]);
  });

  it("links only to the caller's own plans: a missing one refuses the whole import", async () => {
    await expect(ann.c.work.import({ issueKey: "IMP-3", items: [plan(1), plan(2, { revisionOfOriginal: 9 })] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("plan 9") });
    expect(await rows("IMP-3")).toEqual([]);
    // Bob's plan 1 on IMP-1 is not Ann's: a revision of "1" by Bob's import can't point at hers.
    await expect(bob.c.work.import({ issueKey: "IMP-1", items: [plan(5, { revisionOfOriginal: 1 })] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("an item given twice, a plan revising itself or a circle of revisions is refused", async () => {
    await expect(ann.c.work.import({ issueKey: "IMP-3", items: [plan(1), plan(1)] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.c.work.import({ issueKey: "IMP-3", items: [plan(1, { revisionOfOriginal: 1 })] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.c.work.import({ issueKey: "IMP-3", items: [plan(1, { revisionOfOriginal: 2 }), plan(2, { revisionOfOriginal: 1 })] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await rows("IMP-3")).toEqual([]);
  });

  it("issue info given in part changes only that part", async () => {
    await ann.c.work.import({ issueKey: "IMP-1", issue: { description: "Exports fail on large months, also in CSV" }, items: [] });
    const info = (await ann.c.work.issue({ issueKey: "IMP-1" })).info;
    expect(info).toMatchObject({ description: "Exports fail on large months, also in CSV", related: ["IMP-2"] });
    expect(info.verifiedAt).not.toBeNull();
  });

  it("an issue the caller doesn't hold refuses the whole import, by name", async () => {
    await expect(ann.c.work.import({ issueKey: "NOPE-1", items: [plan(1)] })).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("NOPE-1") });
  });

  it("a key held on two connections, none named, is ambiguous: refused, nothing written", async () => {
    const other = await connect(ann.id, OTHER_BASE);
    await hold(ann.id, other, "IMP-4", "elsewhere-IMP-4");
    await expect(ann.c.work.import({ issueKey: "IMP-4", items: [plan(1)] })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await rows("IMP-4")).toEqual([]);
    const named = await ann.c.work.import({ issueKey: "IMP-4", connectionId: other, items: [plan(1)] });
    expect(named.created).toBe(1);
  });

  it("brings questions with it: merged by text, ids kept, an answer given since never undone", async () => {
    for (const who of [ann, bob]) await hold(who.id, await connect(who.id), "IMP-9");
    const withQuestions = { issueKey: "IMP-9", items: [plan(1, { questions: [{ text: "Which cache?" }, { text: "Old export?", answer: "Drop it" }] })] };
    expect(await ann.c.work.import(withQuestions)).toMatchObject({ created: 1 });
    const first = (await ann.c.work.issue({ issueKey: "IMP-9" })).items[0];
    expect(first.questions.map((x) => [x.text, x.answer, x.askedBy])).toEqual([
      ["Which cache?", null, ann.id],
      ["Old export?", "Drop it", ann.id],
    ]);
    expect(first.openQuestions).toBe(1);
    expect(await ann.c.work.import(withQuestions)).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    await bob.c.work.answerQuestion({ id: first.id, questionId: first.questions[0].id, answer: "Redis" });
    const again = { issueKey: "IMP-9", items: [plan(1, { questions: [{ text: "Which cache?", answer: "Memcached" }, { text: "Old export?", answer: "Drop it" }] })] };
    expect(await ann.c.work.import(again)).toMatchObject({ unchanged: 1 });
    // A new question is added; one left out of the import stays.
    expect(await ann.c.work.import({ issueKey: "IMP-9", items: [plan(1, { questions: [{ text: "Tell support?" }] })] })).toMatchObject({ updated: 1 });
    const after = (await ann.c.work.issue({ issueKey: "IMP-9" })).items[0];
    expect(after.questions.map((x) => [x.id, x.text, x.answer])).toEqual([
      [first.questions[0].id, "Which cache?", "Redis"],
      [first.questions[1].id, "Old export?", "Drop it"],
      [expect.any(String), "Tell support?", null],
    ]);
    // Without questions in the import, the row's stay as they are.
    expect(await ann.c.work.import({ issueKey: "IMP-9", items: [plan(1)] })).toMatchObject({ unchanged: 1 });
  });
});
