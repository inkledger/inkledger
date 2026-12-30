import { afterAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArchive } from "./archive";
import { budget } from "./budget";
import { ANSWER_MAX } from "./child";
import { compose } from "./compose";
import { inUtf16 } from "./files";
import { NOTHING_MISSING, type Found } from "./found";
import { createGit } from "./git";
import { readGit } from "./gitArgs";
import { git as ask } from "./history";
import type { Place } from "./library";
import type { Unit } from "./readings";

// What an answer takes is counted while it is made. Before it was, each of these was built whole first:
// longer than any text may be here, so it failed as a broken program does, not as an answer too big.
const base = mkdtempSync(join(tmpdir(), "ikl-budget-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
vi.spyOn(console, "warn").mockImplementation(() => undefined);
const TOO_BIG = { code: "tooBig" };
const LONG = 10 * 1024 * 1024;

async function place(): Promise<Place> {
  const src = join(base, "src");
  const sh = (args: string[], input?: string) => execFileSync("git", args, { input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: ["pipe", "pipe", "ignore"] }).trim();
  sh(["init", "-q", "--bare", "-b", "main", src]);
  const word = `${"m".repeat(LONG - 1)}\n`;
  sh(["--git-dir", src, "fast-import", "--quiet"], `commit refs/heads/main\ncommitter Ada <ada@example.com> 1700000000 +0000\ndata ${LONG}\n${word}M 100644 inline big.txt\ndata ${LONG}\n${word}\n`);
  const git = createGit({ root: base, protocol: "file" });
  const archive = join(base, "archive.git");
  const commit = sh(["--git-dir", src, "rev-parse", "main"]);
  await buildArchive({ full: (a) => git.started(src, a), read: (a) => git.started(archive, a) }, archive, commit, () => false);
  return { archive, git, denied: () => false, at: { branch: "main", readCommit: commit } } as unknown as Place;
}
const unit = (folder: string) => ({ source: { folder, aliases: [] } }) as unknown as Unit;

describe("what an answer takes, counted while it is made", { timeout: 120_000 }, () => {
  it("one commit shown many times over by its format, one file asked many times", async () => {
    const at = await place();
    const run = (command: string) => ask(at, readGit(command), NOTHING_MISSING, new AbortController().signal);
    await expect(run(`log -n 1 --format='${"%B".repeat(60)}'`)).rejects.toMatchObject(TOO_BIG);
    await expect(run(`show ${"HEAD:big.txt ".repeat(60)}`).then((f) => f.kind === "text" && f.text((p) => p).length)).rejects.toMatchObject(TOO_BIG);
    const one = await run("log -n 1 --format=%B");
    expect(one.kind === "commits" && one.commits[0].head.length).toBe(LONG - 1);
  });

  it("several repositories put together", () => {
    const text = "x".repeat(LONG);
    const found: Found = { kind: "commits", commits: [{ hash: "a", at: 1, head: text, body: "" }], page: { skip: 0, limit: 100 }, more: false, reverse: false, short: true, notes: [], missing: NOTHING_MISSING };
    const parts = Array.from({ length: 60 }, (_, i) => ({ unit: unit(`repo${i}`), result: { text: "", error: false, found } }));
    let said: unknown = null;
    try {
      compose({ tool: "git", args: { command: "log -n 100" } }, parts, { every: true, linked: [] });
    } catch (e) {
      said = e;
    }
    expect(said).toMatchObject(TOO_BIG);
  });

  it("a file of nothing but line ends, in two bytes a character", async () => {
    const file = join(base, "ends.txt");
    const bytes = Buffer.alloc(ANSWER_MAX / 2, "\n\0", "latin1");
    bytes.writeUInt16LE(0xfeff, 0);
    writeFileSync(file, bytes);
    const got = await inUtf16(file, bytes.length);
    expect(Array.isArray(got) ? got.length : got).toBe("tooBig");
  });

  it("stops at its end, not before", () => {
    const spend = budget(10);
    spend(4);
    spend(6);
    expect(() => spend(1)).toThrow("32 MB");
  });
});
