// Assessments (contracts/work.ts): a verdict on an issue, one per author and batch, that the team
// reads in Notes › Work (By batch) and that never changes where the issue's work stands, nor reaches
// a client that doesn't ask for the kind.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, person, team } = await import("./testFixtures");

type Who = Awaited<ReturnType<typeof person>>;
let ann: Who, bob: Who, eve: Who;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  eve = await person("Eve");
  await team("Core", ann.id, bob.id);
  await team("Elsewhere", eve.id);
  for (const who of [ann, bob, eve]) {
    const conn = await connect(who.id);
    for (const key of ["TRI-1", "TRI-2", "TRI-3"]) await hold(who.id, conn, key);
  }
});

describe("assessments", () => {
  it("an issue with only assessments stands nowhere, and plain reads don't return them", async () => {
    const saved = await ann.c.work.saveAssessment({ issueKey: "TRI-1", batch: "Triage abbigliamento 15/12", sections: { verdict: "partial", evidence: "Commit abc", next: "Reopen orders", situation: "needsInfo", comment: "Da lettura codice" } });
    expect(saved).toMatchObject({ outcome: "created", item: { kind: "assessment", number: 1, status: "done", batch: "Triage abbigliamento 15/12", sections: { verdict: "partial", situation: "needsInfo", comment: "Da lettura codice" } } });
    const plain = await ann.c.work.issue({ issueKey: "TRI-1" });
    expect(plain).toMatchObject({ state: "none", items: [] });
    const all = await ann.c.work.issue({ issueKey: "TRI-1", kinds: ["plan", "resolution", "assessment"] });
    expect(all.state).toBe("none");
    expect(all.items.map((i) => i.kind)).toEqual(["assessment"]);
    expect((await ann.c.work.tree()).issues.find((i) => i.issueKey === "TRI-1")).toBeUndefined();
    expect((await ann.c.work.tree({ kinds: ["assessment"] })).issues.find((i) => i.issueKey === "TRI-1")?.state).toBe("none");
    expect((await ann.c.work.list({})).items.some((i) => i.kind === "assessment")).toBe(false);
  });

  it("beside a plan, the plan alone says where the issue stands", async () => {
    await ann.c.work.savePlan({ issueKey: "TRI-2", text: "Fix it" });
    await ann.c.work.saveAssessment({ issueKey: "TRI-2", batch: "B1", sections: { verdict: "notResolved" } });
    expect((await ann.c.work.issue({ issueKey: "TRI-2", kinds: ["plan", "assessment"] })).state).toBe("inProgress");
    expect((await ann.c.work.issue({ issueKey: "TRI-2", kinds: ["assessment"] })).state).toBe("inProgress");
    const tri2 = (await ann.c.work.tree({ kinds: ["assessment"] })).issues.find((i) => i.issueKey === "TRI-2");
    expect(tri2).toMatchObject({ state: "inProgress", items: [expect.objectContaining({ kind: "assessment" })] });
    // An import never brings an assessment (it has no batch).
    // @ts-expect-error not a kind an import takes
    await expect(ann.c.work.import({ issueKey: "TRI-2", items: [{ kind: "assessment", originalNumber: 1, status: "done", createdAt: "2026-01-01T00:00:00Z" }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("the same author and batch (any case) rewrite it; another batch or another author is another", async () => {
    const first = await bob.c.work.saveAssessment({ issueKey: "TRI-3", batch: "Round 1", sections: { verdict: "needsInfo" } });
    const again = await bob.c.work.saveAssessment({ issueKey: "TRI-3", batch: "round 1", sections: { verdict: "needsInfo" } });
    expect(again).toMatchObject({ outcome: "unchanged", item: { id: first.item.id } });
    const changed = await bob.c.work.saveAssessment({ issueKey: "TRI-3", batch: "ROUND 1", sections: { verdict: "resolved", evidence: "Tested" } });
    expect(changed).toMatchObject({ outcome: "updated", item: { id: first.item.id, sections: { verdict: "resolved", evidence: "Tested" } } });
    const other = await bob.c.work.saveAssessment({ issueKey: "TRI-3", batch: "Round 2", sections: { verdict: "partial" } });
    expect(other.item).toMatchObject({ number: 2 });
    const anns = await ann.c.work.saveAssessment({ issueKey: "TRI-3", batch: "Round 1", sections: { verdict: "partial" } });
    expect(anns.item.id).not.toBe(first.item.id);
    // Two saves at once: one row, the other rewrites it.
    const both = await Promise.all([1, 2].map((n) => ann.c.work.saveAssessment({ issueKey: "TRI-3", batch: "Race", sections: { verdict: "partial", next: `try ${n}` } })));
    expect(new Set(both.map((b) => b.item.id)).size).toBe(1);
  });

  it("the team reads them by batch; someone outside it doesn't", async () => {
    const page = await bob.c.work.list({ kinds: ["assessment"], batch: "round 1" });
    expect(page.items.map((i) => [i.issueKey, i.authorId]).sort()).toEqual([["TRI-3", ann.id], ["TRI-3", bob.id]].sort());
    expect((await eve.c.work.list({ kinds: ["assessment"] })).items).toEqual([]);
  });

  it("an assessment isn't a plan: no revision of it, no resolution of it, its sections only its own", async () => {
    const a = await ann.c.work.saveAssessment({ issueKey: "TRI-1", batch: "Shape", sections: { verdict: "resolved" } });
    await expect(ann.c.work.classify({ id: a.item.id, relation: "new" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.c.work.saveResolution({ issueKey: "TRI-1", planId: a.item.id, commits: [] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ann.c.work.update({ id: a.item.id, sections: { problem: "x" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // @ts-expect-error a resolution's section isn't an assessment's
    await expect(ann.c.work.saveAssessment({ issueKey: "TRI-1", batch: "Shape", sections: { verdict: "resolved", problem: "x" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await ann.c.work.update({ id: a.item.id, topic: "Clothing" })).topic).toBe("Clothing");
  });

  it("moved where the author already assessed that batch: refused; elsewhere: moved", async () => {
    const one = await ann.c.work.saveAssessment({ issueKey: "TRI-1", batch: "Move", sections: { verdict: "partial" } });
    await ann.c.work.saveAssessment({ issueKey: "TRI-2", batch: "move", sections: { verdict: "partial" } });
    await expect(ann.c.work.move({ id: one.item.id, issueKey: "TRI-2" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await ann.c.work.move({ id: one.item.id, issueKey: "TRI-3" })).issueKey).toBe("TRI-3");
  });
});
