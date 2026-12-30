import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proveArchive } from "./archiveProof";

const base = mkdtempSync(join(tmpdir(), "ikl-archive-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the archive people read history from", () => {
  it("holds nothing that may not be read, whatever git is asked, and all the rest as it was", { timeout: 120_000 }, async () => {
    const proof = await proveArchive(join(base, "proof"));
    expect(proof.problems).toEqual([]);
    expect(proof.commands).toBeGreaterThan(300);
  });
});
