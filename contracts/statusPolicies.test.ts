import { describe, expect, it } from "vitest";
import { resolveAdvance, ruleFor, situationOf, type OfferedTransition, type StatusRule } from "./statusPolicies";

let next = 1;
const rule = (o: Partial<StatusRule> & Pick<StatusRule, "situation" | "targetStatusId" | "targetStatusName">): StatusRule => ({ id: next++, scope: "team", teamId: 1, projectKey: null, allowBackward: false, ...o });
const tr = (id: string, toStatus: string, toStatusId: string, o: Partial<OfferedTransition> = {}): OfferedTransition => ({ id, name: toStatus, toStatus, toStatusId, toCategory: "doing", executable: true, ...o });

const team = [
  rule({ situation: "started", targetStatusId: "3", targetStatusName: "In Lavorazione" }),
  rule({ situation: "fixPushed", targetStatusId: "5", targetStatusName: "Da testare" }),
  rule({ situation: "verified", targetStatusId: "6", targetStatusName: "Fatto" }),
  rule({ situation: "reopened", targetStatusId: "1", targetStatusName: "Aperta" }),
];
const atTodo = { statusId: "1", name: "Aperta", category: "todo" };

describe("which rule applies", () => {
  it("a person's rule for the project beats theirs for every project, which beats the team's", () => {
    const rules = [
      ...team,
      rule({ scope: "user", teamId: null, situation: "fixPushed", targetStatusId: "7", targetStatusName: "In review" }),
      rule({ scope: "user", teamId: null, projectKey: "GEOC", situation: "fixPushed", targetStatusId: "8", targetStatusName: "Pronto" }),
      rule({ projectKey: "GEOC", situation: "fixPushed", targetStatusId: "9", targetStatusName: "Team GEOC" }),
    ];
    expect(ruleFor(rules, "fixPushed", "GEOC")).toMatchObject({ targetStatusId: "8" });
    expect(ruleFor(rules, "fixPushed", "VEND")).toMatchObject({ targetStatusId: "7" });
    expect(ruleFor(team, "fixPushed", "VEND")).toMatchObject({ targetStatusId: "5" });
    expect(ruleFor(rules.filter((r) => r.scope === "team"), "fixPushed", "geoc")).toMatchObject({ targetStatusId: "9" });
  });

  it("two teams saying different things is a conflict, the same thing is not", () => {
    const a = rule({ teamId: 1, situation: "inTest", targetStatusId: "5", targetStatusName: "Da testare" });
    const b = rule({ teamId: 2, situation: "inTest", targetStatusId: "4", targetStatusName: "Test" });
    const c = rule({ teamId: 3, situation: "inTest", targetStatusId: "5", targetStatusName: "Da testare" });
    expect(ruleFor([a, b], "inTest", null)).toEqual({ conflict: [a, b] });
    expect(ruleFor([a, c], "inTest", null)).toBe(a);
    expect(resolveAdvance({ rules: [a, b], situation: "inTest", projectKey: null, current: atTodo, offered: [] }).kind).toBe("conflict");
  });

  it("no rule for the situation says so", () => {
    expect(resolveAdvance({ rules: team, situation: "needsInfo", projectKey: null, current: atTodo, offered: [] })).toEqual({ kind: "noRule" });
  });
});

describe("the transition", () => {
  it("moves by the one transition reaching the target status (by id, then by name)", () => {
    const offered = [tr("21", "In Lavorazione", "3"), tr("31", "Fatto", "6", { toCategory: "done" })];
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: atTodo, offered })).toMatchObject({ kind: "move", transition: { id: "21" } });
    const renamed = [tr("21", "In lavorazione", "", { toStatusId: null })];
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: atTodo, offered: renamed })).toMatchObject({ kind: "move", transition: { id: "21" } });
  });

  it("already there, nothing to do", () => {
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: { statusId: "3", name: "In Lavorazione", category: "doing" }, offered: [] }).kind).toBe("already");
  });

  it("no way from here: the transitions there are, nothing chosen", () => {
    const offered = [tr("21", "In Lavorazione", "3")];
    expect(resolveAdvance({ rules: team, situation: "verified", projectKey: null, current: atTodo, offered })).toMatchObject({ kind: "noTransition", offered });
  });

  it("two doable ways: the user picks; only a way asking for fields: said so", () => {
    const two = [tr("31", "Fatto", "6"), tr("32", "Fatto (chiudi)", "6")];
    expect(resolveAdvance({ rules: team, situation: "verified", projectKey: null, current: atTodo, offered: two })).toMatchObject({ kind: "choose" });
    const asks = [tr("31", "Fatto", "6", { executable: false })];
    expect(resolveAdvance({ rules: team, situation: "verified", projectKey: null, current: atTodo, offered: asks })).toMatchObject({ kind: "needsFields", transition: { id: "31" } });
  });
});

describe("going back", () => {
  const atTest = { statusId: "5", name: "Da testare", category: "doing" };
  it("back by the situations' order is refused unless the rule allows it", () => {
    expect(situationOf(team, atTest, null)).toBe("fixPushed");
    const offered = [tr("11", "In Lavorazione", "3")];
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: atTest, offered })).toMatchObject({ kind: "backward", from: "fixPushed" });
    const allowed = team.map((r) => (r.situation === "started" ? { ...r, allowBackward: true } : r));
    expect(resolveAdvance({ rules: allowed, situation: "started", projectKey: null, current: atTest, offered }).kind).toBe("move");
  });

  it("two teams with the same target but a different leave to go back: the stricter one decides, in any order", () => {
    const others = team.filter((r) => r.situation !== "started");
    const x = rule({ teamId: 1, situation: "started", targetStatusId: "3", targetStatusName: "In Lavorazione", allowBackward: true });
    const y = rule({ teamId: 2, situation: "started", targetStatusId: "3", targetStatusName: "In Lavorazione", allowBackward: false });
    const offered = [tr("11", "In Lavorazione", "3")];
    for (const pair of [[x, y], [y, x]]) {
      expect(resolveAdvance({ rules: [...others, ...pair], situation: "started", projectKey: null, current: atTest, offered }).kind).toBe("backward");
    }
  });

  it("reopened always needs the rule's leave; wontFix never counts as back", () => {
    const done = { statusId: "6", name: "Fatto", category: "done" };
    expect(resolveAdvance({ rules: team, situation: "reopened", projectKey: null, current: done, offered: [tr("41", "Aperta", "1")] }).kind).toBe("backward");
    const wont = [...team, rule({ situation: "wontFix", targetStatusId: "10", targetStatusName: "Non si fa" })];
    expect(resolveAdvance({ rules: wont, situation: "wontFix", projectKey: null, current: done, offered: [tr("51", "Non si fa", "10")] }).kind).toBe("move");
  });

  it("a status no rule names falls back on the categories", () => {
    const review = { statusId: "77", name: "Review", category: "done" };
    const offered = [tr("11", "In Lavorazione", "3")];
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: review, offered, targetCategory: "doing" }).kind).toBe("backward");
    expect(resolveAdvance({ rules: team, situation: "started", projectKey: null, current: atTodo, offered, targetCategory: "doing" }).kind).toBe("move");
  });
});
