// Questionnaires on issues (docs/work/issue-questionnaires.md) through the real router: who reaches one
// (its link opens it to any account, never the issue), answers side by side and in conflict, a new
// version of the form over answers already given, and what the audit log keeps.
import { beforeAll, describe, expect, it } from "vitest";
import type { QuestionField, QuestionnaireDefinition } from "@contracts/questionnaire";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, person, q } = await import("../work/testFixtures");
const { flushAudit } = await import("../lib/audit");

type Who = Awaited<ReturnType<typeof person>>;
/** Ann holds the issues and makes the questionnaires; Bob holds them too; Eve holds nothing and has only the link. */
let ann: Who, bob: Who, eve: Who;
let n = 0;

const outcome = (id = "result"): QuestionField => ({ id, type: "choice", label: "Result", options: [{ value: "ok", label: "OK" }, { value: "ko", label: "KO", problem: true }], counts: true });
const FIELDS: QuestionField[] = [{ id: "ready", type: "checkbox", label: "A test order" }, outcome(), { id: "day", type: "date", label: "Day" }, { id: "notes", type: "text", label: "Notes" }];
const form = (fields: QuestionField[] = FIELDS, title = "Order checks"): QuestionnaireDefinition => ({ format: "questionnaire/1", title, sections: [{ id: "orders", title: "Orders", groups: [{ fields }] }] });
const file = (d: unknown = form()) => JSON.stringify(d);

/** A questionnaire of Ann's on an issue of its own. */
async function made(d = form()): Promise<{ id: string; key: string }> {
  const key = `QA-${++n}`;
  for (const who of [ann, bob]) await hold(who.id, conns.get(who.id)!, key);
  return { id: (await ann.c.questionnaires.create({ issueKey: key, file: file(d) })).id, key };
}
const conns = new Map<number, number>();
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code);
const message = (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  eve = await person("Eve");
  for (const who of [ann, bob]) conns.set(who.id, await connect(who.id));
});

describe("who reaches a questionnaire", () => {
  it("opens to any account by its link, and gives the issue's key only to who doesn't hold it", async () => {
    const { id, key } = await made();
    const seen = await eve.c.questionnaires.get({ id });
    expect(seen).toMatchObject({ issueKey: key, issue: null, canManage: false, definition: { title: "Order checks" } });
    expect(JSON.stringify(seen)).not.toContain("An issue");
    expect(await ann.c.questionnaires.get({ id })).toMatchObject({ issue: { connectionId: conns.get(ann.id), remoteId: `r-${key}` }, canManage: true });
    expect(await eve.c.questionnaires.setAnswer({ id, fieldId: "result", value: "ok", baseRevision: 0, definitionRevision: 1 })).toMatchObject({ status: "saved", answer: { value: "ok", byName: "Eve" } });
  });

  it("is found from the issue only by who holds it, team or not", async () => {
    const { id, key } = await made();
    expect(await bob.c.questionnaires.forIssue({ issueKey: key })).toEqual({ id, title: "Order checks", progress: { total: 1, done: 0, problems: 0 } });
    expect(await code(eve.c.questionnaires.forIssue({ issueKey: key }))).not.toBe("ok");
    expect(await code(eve.c.questionnaires.create({ issueKey: key, file: file() }))).not.toBe("ok");
  });

  it("opens to nobody signed out, nor with a wrong id", async () => {
    const { appRouter } = await import("../router");
    const { id } = await made();
    const out = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: null, sessionId: null, deviceId: "d" });
    expect(await code(out.questionnaires.get({ id }))).toBe("UNAUTHORIZED");
    expect(await code(ann.c.questionnaires.get({ id: "00000000-0000-4000-8000-000000000000" }))).toBe("NOT_FOUND");
  });

  it("is one per issue", async () => {
    const { key } = await made();
    expect(await code(bob.c.questionnaires.create({ issueKey: key, file: file() }))).toBe("CONFLICT");
  });

  it("is changed and deleted by its author only; once their account is erased, by who holds the issue", async () => {
    const { id } = await made();
    for (const who of [bob, eve]) {
      expect(await code(who.c.questionnaires.replace({ id, file: file() }))).toBe("FORBIDDEN");
      expect(await code(who.c.questionnaires.remove({ id }))).toBe("FORBIDDEN");
    }
    await q("UPDATE questionnaires SET author_id = NULL WHERE id = ?", id);
    expect(await code(eve.c.questionnaires.remove({ id }))).toBe("FORBIDDEN");
    expect((await bob.c.questionnaires.get({ id })).canManage).toBe(true);
    await ann.c.questionnaires.setAnswer({ id, fieldId: "notes", value: "x", baseRevision: 0, definitionRevision: 1 });
    await bob.c.questionnaires.remove({ id });
    expect(await code(ann.c.questionnaires.get({ id }))).toBe("NOT_FOUND");
    expect(await q("SELECT 1 FROM questionnaire_answers WHERE questionnaire_id = ?", id)).toEqual([]);
  });
});

describe("answering", () => {
  const set = (who: Who, id: string, fieldId: string, value: string | null, baseRevision = 0, definitionRevision = 1) => who.c.questionnaires.setAnswer({ id, fieldId, value, baseRevision, definitionRevision });

  it("keeps each field on its own: two people on two fields both stay", async () => {
    const { id } = await made();
    await Promise.all([set(ann, id, "result", "ko"), set(bob, id, "notes", "Two mails arrived")]);
    const { answers } = await ann.c.questionnaires.get({ id });
    expect(answers).toMatchObject({ result: { value: "ko", byName: "Ann" }, notes: { value: "Two mails arrived", byName: "Bob" } });
  });

  it("refuses to write over an answer the page hadn't shown, and gives it back", async () => {
    const { id } = await made();
    await set(ann, id, "result", "ok");
    expect(await set(bob, id, "result", "ko")).toMatchObject({ status: "conflict", answer: { value: "ok", byName: "Ann", revision: 1 } });
    expect(await set(bob, id, "result", "ko", 1)).toMatchObject({ status: "saved", answer: { revision: 2 } });
    expect(await set(ann, id, "result", null, 1)).toMatchObject({ status: "conflict", answer: { value: "ko" } });
  });

  it("two people at the very same moment: one is saved, the other told", async () => {
    const { id } = await made();
    const out = await Promise.all([set(ann, id, "notes", "mine"), set(bob, id, "notes", "his")]);
    expect(out.map((o) => o.status).sort()).toEqual(["conflict", "saved"]);
  });

  it("the same answer twice is simply saved", async () => {
    const { id } = await made();
    await set(ann, id, "ready", "true");
    expect(await set(bob, id, "ready", "true")).toMatchObject({ status: "saved", answer: { revision: 1, byName: "Ann" } });
  });

  it("an answer taken back goes on from its revision: an older page still conflicts", async () => {
    const { id } = await made();
    await set(ann, id, "result", "ok");
    await set(ann, id, "result", null, 1);
    await set(ann, id, "result", "ok", 2);
    expect(await set(bob, id, "result", "ko", 1)).toMatchObject({ status: "conflict" });
  });

  it.each([["result", "maybe"], ["ready", "yes"], ["day", "2026-02-30"], ["day", "tomorrow"], ["gone", "x"]])("refuses %s = %s", async (fieldId, value) => {
    const { id } = await made();
    expect(await code(set(ann, id, fieldId, value))).toBe("BAD_REQUEST");
    expect((await ann.c.questionnaires.get({ id })).answers).toEqual({});
  });

  it("text of spaces only is no answer; a revision never seen is refused", async () => {
    const { id } = await made();
    expect(await set(ann, id, "notes", "  \n")).toMatchObject({ status: "saved", answer: { value: null } });
    expect(await code(set(ann, id, "result", "ok", 7))).toBe("BAD_REQUEST");
  });
});

describe("a new version of the form", () => {
  const answered = async () => {
    const { id } = await made();
    for (const [fieldId, value] of [["result", "ko"], ["notes", "Slow"]]) await ann.c.questionnaires.setAnswer({ id, fieldId, value, baseRevision: 0, definitionRevision: 1 });
    return id;
  };

  it("keeps the answers over new words, order, fields and options", async () => {
    const id = await answered();
    const next = form([{ id: "notes", type: "text", label: "Anything else" }, { id: "extra", type: "checkbox", label: "New" }, { id: "result", type: "choice", label: "Outcome", options: [{ value: "ko", label: "Failed", problem: true }, { value: "skipped", label: "Skipped" }] }], "Order checks, again");
    expect(await ann.c.questionnaires.replace({ id, file: file(next) })).toEqual({ status: "replaced" });
    const now = await ann.c.questionnaires.get({ id });
    expect(now).toMatchObject({ definitionRevision: 2, definition: next, answers: { result: { value: "ko" }, notes: { value: "Slow" } } });
  });

  it("is refused whole, naming each answered field it would lose, and changes nothing", async () => {
    const id = await answered();
    const before = await ann.c.questionnaires.get({ id });
    expect(await ann.c.questionnaires.replace({ id, file: file(form([{ id: "ready", type: "checkbox", label: "Kept" }])) })).toEqual({
      status: "blocked",
      fields: [{ id: "result", label: "Result", reason: "missing" }, { id: "notes", label: "Notes", reason: "missing" }],
    });
    const retyped = form([{ id: "notes", type: "date", label: "Notes" }, { id: "result", type: "choice", label: "Result", options: [{ value: "ok", label: "OK" }, { value: "no", label: "No" }] }]);
    expect(await ann.c.questionnaires.replace({ id, file: file(retyped) })).toMatchObject({ status: "blocked", fields: [{ id: "result", reason: "option" }, { id: "notes", reason: "type" }] });
    expect(await ann.c.questionnaires.get({ id })).toEqual(before);
  });

  it("an answer taken back blocks nothing", async () => {
    const id = await answered();
    for (const fieldId of ["result", "notes"]) await ann.c.questionnaires.setAnswer({ id, fieldId, value: null, baseRevision: 1, definitionRevision: 1 });
    expect(await ann.c.questionnaires.replace({ id, file: file(form([{ id: "other", type: "text", label: "Other" }])) })).toEqual({ status: "replaced" });
  });

  it("a page still on the old version writes nothing and is told", async () => {
    const id = await answered();
    await ann.c.questionnaires.replace({ id, file: file() });
    expect(await bob.c.questionnaires.setAnswer({ id, fieldId: "ready", value: "true", baseRevision: 0, definitionRevision: 1 })).toEqual({ status: "changed" });
    expect((await ann.c.questionnaires.get({ id })).answers.ready).toBeUndefined();
  });
});

describe("the form's file", () => {
  const refusal = async (d: unknown) => {
    const key = `BAD-${++n}`;
    await hold(ann.id, conns.get(ann.id)!, key);
    return message(ann.c.questionnaires.create({ issueKey: key, file: typeof d === "string" ? d : file(d) }));
  };

  it("says where it is wrong", async () => {
    expect(await refusal("{")).toMatch(/JSON/);
    expect(await refusal({ ...form(), version: 2 })).toMatch(/version/);
    expect(await refusal(form([{ id: "a", type: "text", label: "" }]))).toContain("sections[0].groups[0].fields[0].label");
    expect(await refusal(form([{ id: "a", type: "table", label: "A" } as unknown as QuestionField]))).toContain("sections[0].groups[0].fields[0].type");
    expect(await refusal(form([{ id: "a", type: "text", label: "A", counts: true } as unknown as QuestionField]))).toContain("counts");
  });

  it("refuses an id or an option used twice, and too many questions", async () => {
    expect(await refusal(form([outcome("a"), { id: "a", type: "text", label: "A" }]))).toMatch(/\ba\b/);
    expect(await refusal(form([{ id: "c", type: "choice", label: "C", options: [{ value: "x", label: "1" }, { value: "x", label: "2" }] }]))).toMatch(/\bx\b/);
    const many = { ...form(), sections: [0, 1].map((s) => ({ id: `s${s}`, title: "S", groups: [{ fields: Array.from({ length: 151 }, (_, i) => ({ id: `f${s}-${i}`, type: "checkbox", label: "F" })) }] })) };
    expect(await refusal(many)).toMatch(/300/);
  });

  it("reads one saved with a byte order mark", async () => {
    expect(await refusal(`\uFEFF${file()}`)).toBe("");
  });
});

describe("the audit log", () => {
  it("has one event per change, with the field and never the answer's words", async () => {
    await flushAudit();
    const [{ last }] = await q<{ last: number | null }>("SELECT max(id) AS last FROM audit_events");
    const { id, key } = await made();
    await eve.c.questionnaires.setAnswer({ id, fieldId: "notes", value: "a secret remark", baseRevision: 0, definitionRevision: 1 });
    await ann.c.questionnaires.replace({ id, file: file(form([outcome()])) });
    await ann.c.questionnaires.remove({ id });
    await flushAudit();
    const rows = await q<{ action: string; actor_user_id: number; target_owner_user_id: number; after: string }>("SELECT action, actor_user_id, target_owner_user_id, after FROM audit_events WHERE id > ? ORDER BY id", last ?? 0);
    expect(rows.map((r) => [r.action, r.actor_user_id, r.target_owner_user_id])).toEqual([
      ["questionnaires.create", ann.id, ann.id],
      ["questionnaires.setAnswer", eve.id, ann.id],
      ["questionnaires.replace", ann.id, ann.id],
      ["questionnaires.remove", ann.id, ann.id],
    ]);
    expect(rows.map((r) => JSON.parse(r.after) as unknown)).toEqual([
      expect.objectContaining({ issueKey: key, fields: 4 }),
      expect.objectContaining({ fieldId: "notes", answered: true, outcome: "saved" }),
      expect.objectContaining({ outcome: "blocked", blocked: ["notes"] }),
      expect.objectContaining({ answers: 1 }),
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret remark");
  });
});
