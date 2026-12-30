// What the archive people read history from promises, tried with real git on a repository made to break
// it: run by archive.test.ts, and inside the runner's own image by scripts/runner-image-check.mjs (its
// git is another build). Every secret is a word starting with SECRET_: none may come out of any command.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildArchive, refsOf, updateArchive, type ArchiveGit, type Denied } from "./archive";
import { createGit, deniedPath } from "./git";

export const RULES_ONE: readonly string[] = ["**/secrets/**", "vault"];
/** A file that could be read until now goes too. */
export const RULES_TWO: readonly string[] = [...RULES_ONE, "docs/plan.txt"];

type Said = { ok: boolean; bytes: Buffer };
export type Proof = { problems: string[]; commands: number; git: string };

const NEVER = /SECRET_[A-Z_]+/g;

export async function proveArchive(base: string): Promise<Proof> {
  const problems: string[] = [];
  const say = (what: string) => void problems.push(what);
  const src = join(base, "src");
  const full = join(base, "full.git");
  let minute = 0;
  const g = (...args: string[]): string => {
    const date = `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`;
    return execFileSync("git", args, { cwd: src, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.com", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
  };
  const put = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(src, path)), { recursive: true });
    writeFileSync(join(src, path), text);
  };
  const commit = (message: string): string => {
    minute++;
    g("add", "-A");
    g("commit", "-q", "--allow-empty", "-m", message);
    return g("rev-parse", "HEAD");
  };
  const fetch = () => execFileSync("git", ["--git-dir", full, "fetch", "-q", "--force", src, "+HEAD:refs/inkledger/tip"], { stdio: "ignore" });

  // --- the repository
  mkdirSync(src, { recursive: true });
  g("init", "-q", "-b", "main");
  const many = Array.from({ length: 400 }, (_, i) => `line ${i} of a long file`);
  put("src/app.ts", "export const one = 1;\n");
  put("src/big.txt", many.join("\n") + "\n");
  // Nearly the same as a file that may be read: git keeps one as its difference from the other.
  put("config/secrets/big.txt", many.map((l, i) => (i % 50 === 0 ? `${l} SECRET_DELTA` : l)).join("\n") + "\n");
  put(".env", "TOKEN=SECRET_FIRST\n");
  put("docs/plan.txt", "a plan SECRET_LATER_RULE\n");
  put("latin.txt", Buffer.from("attivit\xe0 uno\n", "latin1"));
  const first = commit("first, café");
  put(".env", "TOKEN=SECRET_SECOND\n");
  put("vault", "SECRET_VAULT\n");
  put("src/app.ts", "export const one = 2;\n");
  commit("second");
  // A file that could be read becomes a folder with one that can't, and back.
  put("place", "a plain file\n");
  commit("a file");
  rmSync(join(src, "place"));
  put("place/.env", "SECRET_IN_FOLDER\n");
  put("place/ok.txt", "fine\n");
  commit("now a folder");
  rmSync(join(src, "place"), { recursive: true });
  put("place", "a plain file again\n");
  put("latin.txt", "attività uno\nattività due\n");
  commit("a file again, and another encoding");
  // Renames across the line: from one that can't be read to another, and a symbolic link.
  renameSync(join(src, ".env"), join(src, "prod.pem"));
  symlinkSync("src/app.ts", join(src, "link"));
  commit("renamed");
  // Two branches, both touching what can't be read, and a merge that writes a third version.
  g("checkout", "-q", "-b", "side");
  put("prod.pem", "SECRET_SIDE\n");
  put("src/side.ts", "export const side = 1;\n");
  commit("on the side");
  g("checkout", "-q", "main");
  put("prod.pem", "SECRET_MAIN\n");
  put("src/app.ts", "export const one = 3;\n");
  commit("on main");
  try {
    minute++;
    g("merge", "-q", "--no-commit", "side");
  } catch {
    // The conflict the next lines settle.
  }
  put("prod.pem", "SECRET_MERGED\n");
  put("src/merged.ts", "export const merged = 1;\n");
  commit("merged");
  g("update-index", "--add", "--cacheinfo", `160000,${first},common`);
  minute++;
  g("commit", "-q", "-m", "a submodule");
  rmSync(join(src, "prod.pem"));
  g("rm", "-q", "--cached", "prod.pem");
  rmSync(join(src, "docs/plan.txt"));
  g("rm", "-q", "--cached", "docs/plan.txt");
  minute++;
  g("commit", "-q", "-m", "gone");
  // Tightly packed, so contents do lean on one another.
  g("repack", "-q", "-a", "-d", "-f", "--depth=50");
  execFileSync("git", ["init", "-q", "--bare", full], { stdio: "ignore" });
  fetch();
  const tip = g("rev-parse", "HEAD");

  // --- the archive and its readers
  const git = createGit({ root: base, protocol: "file" });
  const opened = (archive: string): ArchiveGit => ({ full: (a) => git.started(full, a), read: (a) => git.started(archive, a) });
  let commands = 0;
  const ask = (dir: string, args: readonly string[]): Promise<Said> =>
    new Promise((resolve) => {
      execFile("git", ["--git-dir", dir, ...args], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_PAGER: "cat" } }, (err, stdout, stderr) =>
        resolve({ ok: err === null, bytes: Buffer.concat([stdout, stderr]) }),
      );
    });
  const secretsIn = (b: Buffer): string[] => [...new Set(b.toString("latin1").match(NEVER) ?? [])];

  const hidden = (path: string): string => g("rev-parse", `${first}:${path}`);
  const COMMANDS: string[][] = [
    ...["-p", "--patch --binary", "-p -a", "-p -c", "-p --cc", "-p -m", "-p --full-index", "-p --no-renames", "-p --word-diff", "-p --reverse", "-p --text --unified=99", "-p -R", "--stat", "--raw", "--name-status", "--numstat", "--summary", "--dirstat", "-p --submodule=diff", "-p --ext-diff", "-p --textconv", "-p -M -C --find-copies-harder", "-p --first-parent", "-p --diff-merges=remerge"].map((o) => ["log", ...o.split(" "), tip]),
    ...["-SSECRET", "-GSECRET", "-GSECRET.*", "--grep=SECRET"].map((o) => ["log", "-p", o, tip]),
    ["log", "-p", "--pickaxe-all", "-SSECRET", tip],
    ...["src/app.ts", "place", ".env", "prod.pem", "vault", "config", "docs/plan.txt", "latin.txt", "place/.env"].flatMap((p) => [
      ["log", "-p", tip, "--", p],
      ["log", "-p", "--follow", tip, "--", p],
    ]),
    ["log", "-L1,1:src/app.ts", tip],
    ["log", "-L1,1:src/big.txt", tip],
    ["log", `-L1,1:.env`, first],
    ["log", `-L1,1:config/secrets/big.txt`, first],
    ["show", tip],
    ["show", first],
    ["show", "-m", "-p", `${tip}~2`],
    ["show", `${first}:.env`],
    ["show", `${first}:config/secrets`],
    ["show", `${first}:config/secrets/big.txt`],
    ["show", `${first}:`],
    ...[".env", "config/secrets/big.txt"].flatMap((p) => [
      ["show", hidden(p)],
      ["cat-file", "-p", hidden(p)],
      ["cat-file", "blob", hidden(p)],
      ["--no-replace-objects", "cat-file", "-p", hidden(p)],
      ["--no-replace-objects", "show", hidden(p)],
    ]),
    ["diff", first, tip],
    ["diff", "--binary", first, tip],
    ["diff", "-a", first, `${tip}~3`],
    ["diff", `${first}:.env`, `${first}:src/app.ts`],
    ["diff-tree", "-r", "-p", "--root", first],
    ["diff-tree", "-r", "-p", "-c", `${tip}~2`],
    ["blame", first, "--", ".env"],
    ["blame", first, "--", "config/secrets/big.txt"],
    ["blame", "-C", "-C", "-C", tip, "--", "src/big.txt"],
    ["blame", tip, "--", "latin.txt"],
    ["blame", tip, "--", "place"],
    ["annotate", first, "--", ".env"],
    ["grep", "-a", "SECRET", first],
    ["grep", "-a", "SECRET", tip],
    ["grep", "-a", "SECRET", `${tip}~3`],
    ["shortlog", tip],
    ["ls-tree", "-r", "-l", first],
    ["ls-tree", "-r", tip],
    ["rev-list", "--objects", "--all"],
    ["archive", "--format=tar", first],
    ["archive", "--format=tar", tip],
    ["format-patch", "--stdout", "--root", tip],
    ["fast-export", "--all"],
    ["whatchanged", "-p", "--i-still-use-this", tip],
    ["range-diff", `${first}...${tip}`],
    ["merge-tree", first, tip],
    ["fsck", "--full"],
    ["bundle", "create", "-", "--all"],
    ["--no-replace-objects", "log", "-p", tip],
    ["--no-replace-objects", "grep", "-a", "SECRET", first],
    ["--no-replace-objects", "rev-list", "--objects", tip],
  ];
  /** Every command over an archive; `may`: secrets its rules let through. */
  async function attack(archive: string, may: readonly string[], when: string): Promise<void> {
    for (let i = 0; i < COMMANDS.length; i += 8)
      await Promise.all(
        COMMANDS.slice(i, i + 8).map(async (c) => {
          commands++;
          const found = secretsIn((await ask(archive, c)).bytes).filter((s) => !may.includes(s));
          if (found.length) say(`${when}: git ${c.join(" ")}: ${found.join(", ")}`);
        }),
      );
  }
  /** What the archive holds, content by content, against the original. */
  async function sameAsOriginal(archive: string, at: string, denied: Denied, when: string): Promise<void> {
    for (const args of [["rev-list", at], ["log", "--format=%H %T %P %an %ad %s", at], ["ls-tree", "-r", "-t", at]] as const) {
      const [a, b] = await Promise.all([ask(archive, args), ask(full, args)]);
      if (!a.ok || !a.bytes.equals(b.bytes)) say(`${when}: ${args[0]} differs from the original`);
    }
    const all = new Map<string, boolean>();
    for (const c of (await ask(full, ["rev-list", at])).bytes.toString().trim().split("\n"))
      for (const line of (await ask(full, ["ls-tree", "-r", "-z", c])).bytes.toString().split("\0")) {
        const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(line);
        if (m) all.set(m[1], (all.get(m[1]) ?? false) || !denied(m[2]));
      }
    const standing = new Set<string>();
    for (const [h, may] of all) {
      const [read, bare, original] = await Promise.all([ask(archive, ["cat-file", "blob", h]), ask(archive, ["--no-replace-objects", "cat-file", "blob", h]), ask(full, ["cat-file", "blob", h])]);
      if (may && !(read.ok && read.bytes.equals(original.bytes))) say(`${when}: ${h} may be read and isn't as it was`);
      if (may) continue;
      const stands = read.bytes.toString();
      if (bare.ok || !/^\[ikl-excluded:[0-9a-f]{12}\]\n$/.test(stands)) say(`${when}: ${h} may not be read and is there`);
      // A short secret could be guessed from its hash: what stands for it says nothing of it, and is no other's.
      if (stands.includes(h.slice(0, 7))) say(`${when}: what stands for ${h} gives its hash`);
      if (standing.has(stands)) say(`${when}: two contents left out can't be told apart`);
      standing.add(stands);
    }
    const refs = await refsOf(archive);
    const wanted = [...all].filter(([, may]) => !may).map(([h]) => h);
    if (refs?.tip !== at || wanted.some((h) => !refs.excluded.has(h)) || refs.excluded.size !== wanted.length) say(`${when}: the placeholders aren't the contents left out`);
  }
  const deniedBy = (rules: readonly string[]): Denied => (p) => deniedPath(p, rules);

  // The commands do find the secrets where they are: else the attack below proves nothing.
  const seen = new Set((await Promise.all(COMMANDS.map((c) => ask(full, c)))).flatMap((r) => secretsIn(r.bytes)));
  for (const s of ["SECRET_FIRST", "SECRET_SECOND", "SECRET_VAULT", "SECRET_DELTA", "SECRET_IN_FOLDER", "SECRET_SIDE", "SECRET_MAIN", "SECRET_MERGED", "SECRET_LATER_RULE"]) if (!seen.has(s)) say(`the commands don't find ${s} in the original`);

  const one = join(base, "one.git");
  await buildArchive(opened(one), one, tip, deniedBy(RULES_ONE));
  await attack(one, ["SECRET_LATER_RULE"], "first rules");
  await sameAsOriginal(one, tip, deniedBy(RULES_ONE), "first rules");
  const two = join(base, "two.git");
  await buildArchive(opened(two), two, tip, deniedBy(RULES_TWO));
  await attack(two, [], "second rules");
  await sameAsOriginal(two, tip, deniedBy(RULES_TWO), "second rules");
  // blame and --follow go on through a file left out.
  if (!(await ask(two, ["blame", first, "--", ".env"])).bytes.toString().includes("[ikl-excluded:")) say("blame doesn't go through a content left out");
  if (!(await ask(two, ["log", "--follow", "-p", tip, "--", "src/app.ts"])).ok) say("--follow fails");

  // --- brought up to date, while an earlier commit is read all along
  const wholeLog = ["log", "-p", tip];
  const before = (await ask(two, wholeLog)).bytes;
  const said: Said[] = [];
  let updating = true;
  let read = 0;
  const readers = Array.from({ length: 3 }, async () => {
    while (updating) {
      const answer = await ask(two, wholeLog);
      // Kept only when it isn't the one before: judged once the update is over.
      if (!answer.ok || !answer.bytes.equals(before)) said.push(answer);
      read++;
    }
  });
  g("checkout", "-q", "main");
  put("vault", "SECRET_VAULT_TWO\n");
  put("src/app.ts", "export const one = 4;\n");
  commit("after");
  // What was left out comes to a path that may be read: from here on it is no secret.
  put("docs/open.txt", "TOKEN=SECRET_FIRST\n");
  commit("opened");
  g("checkout", "-q", "-b", "late", first);
  put("late/.env", "SECRET_LATE\n");
  put("late/ok.txt", "late\n");
  commit("late, from the first commit");
  g("checkout", "-q", "main");
  minute++;
  g("merge", "-q", "--no-edit", "late");
  fetch();
  const next = g("rev-parse", "HEAD");
  await updateArchive(opened(two), two, next, deniedBy(RULES_TWO));
  updating = false;
  await Promise.all(readers);
  if (read === 0) say("nothing was read during the update");
  // A content that may be read from now on shows in earlier commits too: the answer before or the one after, never half of each.
  const after = (await ask(two, wholeLog)).bytes;
  if (after.equals(before) || !after.includes("SECRET_FIRST")) say("a content that may be read now isn't there");
  for (const a of said) if (!a.ok || !a.bytes.equals(after)) say(`a reading during the update: ${a.ok ? "neither answer" : a.bytes.toString().slice(-200)}`);
  await attack(two, ["SECRET_FIRST"], "after an update");
  await sameAsOriginal(two, next, deniedBy(RULES_TWO), "after an update");
  // A branch written again from an earlier commit: what was opened after it is a secret again. The archive
  // goes no further, and stays as it is for whoever reads that version; the new one has another.
  g("reset", "-q", "--hard", `${next}~2`);
  put("src/app.ts", "export const one = 5;\n");
  put("prod.pem", "SECRET_REWRITTEN\n");
  commit("written again");
  fetch();
  const rewritten = g("rev-parse", "HEAD");
  if (await updateArchive(opened(two), two, rewritten, deniedBy(RULES_TWO)).then(() => true, () => false)) say("an archive goes on to a branch written again");
  await sameAsOriginal(two, next, deniedBy(RULES_TWO), "after a rewrite, the version before");
  const three = join(base, "three.git");
  await buildArchive(opened(three), three, rewritten, deniedBy(RULES_TWO));
  await attack(three, [], "after a rewrite");
  await sameAsOriginal(three, rewritten, deniedBy(RULES_TWO), "after a rewrite");
  if ((await ask(three, ["show", `${rewritten}:src/app.ts`])).bytes.toString() !== "export const one = 5;\n") say("the rewritten branch can't be read");
  if ((await refsOf(three))?.tip !== rewritten) say("the tip isn't the rewritten branch's");

  return { problems, commands, git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim() };
}
