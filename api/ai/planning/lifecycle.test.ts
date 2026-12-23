import { describe, expect, it } from "vitest";
import type { LocalOutcome } from "@contracts/aiLocal";

process.env.DATABASE_URL = ":memory:";

const { backoffMs, filesReadOf, MAX_ATTEMPTS } = await import("./lifecycle");

describe("a claimed run's life, one way on the server and on a desktop", () => {
  it("waits a minute, then twice as long each try, for a few tries", () => {
    expect([1, 2, 3].map(backoffMs)).toEqual([60_000, 120_000, 240_000]);
    expect(MAX_ATTEMPTS).toBe(3);
  });

  it("lists each file read once, by folder when it had several, never its own folder's", () => {
    const seen = (root: string, path: string, ok = true, via = "read") => ({ root, path, ok, via }) as unknown as LocalOutcome["observed"][number];
    const observed = [seen("app", "a.ts"), seen("app", "a.ts"), seen("", "playbook.md"), seen("lib", "b.ts"), seen("app", "c.ts", false), seen("app", "d.ts", true, "grep")];
    expect(filesReadOf(observed, ["app", "lib"])).toEqual(["app/a.ts", "lib/b.ts"]);
    expect(filesReadOf(observed, ["app"])).toEqual(["a.ts", "b.ts"]);
  });
});
