import { describe, expect, it } from "vitest";
import { FILL, fillOf } from "./split";

describe("my work vs Claude's as chart series", () => {
  it("uses only chart-focus, two tones and Other in high contrast, its usual tones elsewhere", () => {
    const keys = Object.keys(FILL) as (keyof typeof FILL)[];
    const high = new Set(keys.map(k => fillOf(k, true)));
    expect([...high].filter(f => /chart-tone-[45]/.test(f))).toEqual([]);
    expect(fillOf("idle", true)).toBe("bg-chart-other");
    expect(keys.map(k => fillOf(k, false))).toEqual(keys.map(k => FILL[k]));
  });
});
