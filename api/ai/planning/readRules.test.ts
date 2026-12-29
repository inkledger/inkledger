// One read rule for a run's files: what the server refuses in a desktop's report is what the
// runner leaves out of a checkout.
import { describe, expect, it } from "vitest";
import type { LocalOutcome } from "@contracts/aiLocal";

process.env.DATABASE_URL = ":memory:";

const { forbiddenRead } = await import("./local");
const { deniedPath } = await import("../../code/runner/git");

describe("a run's read rule, the same on both sides", () => {
  it("the server and the runner agree on every path", () => {
    const deny = ["docs/internal/**", "*.sql", "{build,dist}"];
    const paths = ["src/app.ts", "src/.env", "a/.git/config", "docs/internal/x.md", "docs/public/x.md", "db/seed.sql", "dist/app.js", "keys/id.pem", ".env.example"];
    for (const path of paths) {
      const read = { root: "app", path, ok: true, via: "read" } as unknown as LocalOutcome["observed"][number];
      expect(forbiddenRead([read], ["app"], deny) !== null, path).toBe(deniedPath(path, deny));
    }
  });
});
