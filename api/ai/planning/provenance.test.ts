// A run's provenance (the JSON kept with it): read one way everywhere (api/ai/planning/store.ts).
import { describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

describe("a run's provenance", () => {
  it("an object as kept; anything else (not JSON, not an object) reads as empty", async () => {
    const { provenanceOf } = await import("./store");
    expect(provenanceOf({ provenance: '{"locale":"it","askedBy":7}' })).toEqual({ locale: "it", askedBy: 7 });
    for (const bad of [null, "", "not json", "[1,2]", "3", "null"]) expect(provenanceOf({ provenance: bad }), String(bad)).toEqual({});
  });

  it("its locale (English when none fits) and who asked (null when unknown)", async () => {
    const { askedByOf, runLocaleOf } = await import("./store");
    expect(runLocaleOf({ provenance: '{"locale":"it"}' })).toBe("it");
    expect(runLocaleOf({ provenance: '{"locale":"xx"}' })).toBe("en");
    expect(runLocaleOf({ provenance: null })).toBe("en");
    expect(askedByOf({ provenance: '{"askedBy":7}' })).toBe(7);
    expect(askedByOf({ provenance: '{"askedBy":"7"}' })).toBeNull();
  });
});
