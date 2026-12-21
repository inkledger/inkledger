import { describe, expect, it } from "vitest";
import { dayKeyInput } from "./inputs";

describe("a day given as YYYY-MM-DD", () => {
  it("is a real day, said wrong in the words asked", () => {
    const day = dayKeyInput(() => "not a day");
    expect(day.parse("2028-02-29")).toBe("2028-02-29");
    for (const bad of ["2026-02-30", "2026-13-01", "2026-2-3", "tomorrow", ""]) expect(day.safeParse(bad).error?.issues.map((i) => i.message)).toEqual(["not a day"]);
  });
});
