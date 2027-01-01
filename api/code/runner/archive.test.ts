import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { buildArchive, updateArchive, type ArchiveGit } from "./archive";
import { proveArchive } from "./archiveProof";
import { createGit } from "./git";
import { gitIn } from "./gitSim";

const base = mkdtempSync(join(tmpdir(), "ikl-archive-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the archive people read history from", () => {
  it("holds nothing that may not be read, whatever git is asked, and all the rest as it was", { timeout: 240_000 }, async () => {
    const proof = await proveArchive(join(base, "proof"));
    expect(proof.problems).toEqual([]);
    expect(proof.commands).toBeGreaterThan(300);
  });

  it("isn't brought up to date when something nobody asked for came with it, nor after an update cut off", { timeout: 60_000 }, async () => {
    const src = join(base, "src");
    mkdirSync(src);
    const sh = (...args: string[]) => gitIn(src, args);
    const commit = (text: string) => {
      writeFileSync(join(src, "a.txt"), text);
      sh("add", "-A");
      sh("commit", "-q", "-m", text);
      return sh("rev-parse", "HEAD");
    };
    sh("init", "-q", "-b", "main");
    const first = commit("one");
    const git = createGit({ root: base, protocol: "file" });
    const archive = join(base, "stray.git");
    const opened: ArchiveGit = { full: (a) => git.started(join(src, ".git"), a), read: (a) => git.started(archive, a) };
    const never = () => false;
    await buildArchive(opened, archive, first, never);
    const next = commit("two");
    /** As it packs, a content of no commit comes too. */
    const stray: ArchiveGit = {
      ...opened,
      full: (a) => {
        if (a.includes("pack-objects")) execFileSync("git", ["--git-dir", archive, "hash-object", "-w", "--stdin"], { input: "nobody asked" });
        return opened.full(a);
      },
    };
    await expect(updateArchive(stray, archive, next, never)).rejects.toThrow("nobody asked for");
    // It is there now, and was before the next try: still not taken for good.
    await expect(updateArchive(opened, archive, next, never)).rejects.toThrow("cut off");
  });
});
