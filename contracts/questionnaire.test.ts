import { describe, expect, it } from "vitest";
import { progressOf, type QuestionField } from "./questionnaire";

const choice = (id: string, counts?: boolean): QuestionField => ({ id, type: "choice", label: id, options: [{ value: "ok", label: "OK" }, { value: "ko", label: "KO", problem: true }], ...(counts ? { counts } : {}) });
const text = (id: string): QuestionField => ({ id, type: "text", label: id });

describe("a questionnaire's progress", () => {
  it("counts the outcomes only, when there are some", () => {
    const fields = [choice("a", true), choice("b", true), choice("c", true), choice("free"), text("notes")];
    expect(progressOf(fields, { a: { value: "ok" }, b: { value: "ko" }, c: { value: null }, free: { value: "ko" }, notes: { value: "x" } })).toEqual({ total: 3, done: 2, problems: 1 });
  });

  it("counts every field when none is an outcome", () => {
    expect(progressOf([choice("a"), text("notes")], { a: { value: "ko" } })).toEqual({ total: 2, done: 1, problems: 1 });
  });
});
