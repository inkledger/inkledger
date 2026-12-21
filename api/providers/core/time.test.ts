import { describe, expect, it } from "vitest";
import { localDateOrNull } from "./time";

describe("a plain day from a service", () => {
  it("is the day it says, or none when it can't be read as one", () => {
    expect(localDateOrNull("2026-10-14")).toBe("2026-10-14");
    for (const text of ["2026-02-30", "", "2026-10-14T08:00:00Z", "14/10/2026", null, undefined, 20261014]) expect(localDateOrNull(text)).toBeNull();
  });
});
