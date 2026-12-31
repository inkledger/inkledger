import { describe, expect, it } from "vitest";
import { lineOf, wordsOf } from "../gitWords";
import { isHeavy, piecesOf, readGit } from "./gitArgs";
import { asRust } from "./history";

const why = (line: string): string => {
  try {
    return `taken: ${JSON.stringify(readGit(line).options)}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

describe("a git command, read word by word", () => {
  it.each([
    ["log -S 'a b' --author=\"O'Neil\"", ["log", "-S", "a b", "--author=O'Neil"]],
    ['log --grep="a \\"b\\" \\\\ | c"', ["log", '--grep=a "b" \\ | c']],
    ["log -S''  -- 'a file.ts'", ["log", "-S", "--", "a file.ts"]],
    ["log --author='CORP\\ada'", ["log", "--author=CORP\\ada"]],
    // A | in the text of an option, with no quotes: no shell reads this line, so it isn't a pipe.
    ["log -E --grep=fix(es)?|bug --format=%h|%ad|%s -5", ["log", "-E", "--grep=fix(es)?|bug", "--format=%h|%ad|%s", "-5"]],
    ["log --format=%h %ad %s -5 -- %x", ["log", "--format=%h %ad %s", "-5", "--", "%x"]],
    ["log --grep one|two -Ga|b", ["log", "--grep", "one|two", "-Ga|b"]],
    ["log --grep=sort\\|head", ["log", "--grep=sort\\|head"]],
    ["log --grep=headers|category", ["log", "--grep=headers|category"]],
  ])("%s", (line, words) => {
    expect(wordsOf(line)).toEqual({ ok: true, words });
    expect(wordsOf(lineOf(words))).toEqual({ ok: true, words });
  });

  it.each(["log --format=%h|head -5", "log --grep=fix|wc", "log --grep=a|sort|uniq -c", "log --grep=fix| head", "log --grep=fix |head", "log --grep=a||b", "log --oneline|more", "log a|b", "log | head", "log; rm -rf x", "log && ls", "log > out", "log < in", "show $(cat x)", "show `x`", "log &", "log\nshow"])("never a second command: %s", (line) => {
    expect(wordsOf(line)).toMatchObject({ ok: false, error: expect.stringContaining("one git command per call") });
  });

  it("a quote never closed is said", () => expect(wordsOf("log -S 'a")).toMatchObject({ ok: false, error: expect.stringContaining("never closed") }));
});

describe("options", () => {
  it.each<[string, Partial<ReturnType<typeof readGit>>]>([
    ["log -n 5 --skip=10", { limit: 5, skip: 10 }],
    ["git log -5", { limit: 5 }],
    ["log -n5", { limit: 5 }],
    ["log --max-count 7", { limit: 7 }],
    ["log -Sfoo", { search: { letter: "S", text: "foo" } }],
    ["log -S -p", { search: { letter: "S", text: "-p" }, options: [] }],
    ["log -G 'a.*b' -i", { search: { letter: "G", text: "a.*b" }, patterns: { ignoreCase: true, syntax: "basic", all: false } }],
    ["log --grep fix --grep=bug --all-match -E", { greps: ["fix", "bug"], patterns: { ignoreCase: false, syntax: "extended", all: true } }],
    ["log --author ada --since 2026-09-01 --until=2026-09-30", { options: ["--author=ada", "--since=2026-09-01T00:00:00", "--until=2026-09-30T23:59:59"] }],
    ["log --since='2 weeks ago'", { options: ["--since=2 weeks ago"] }],
    ["log --oneline --name-only", { options: ["--name-only"], short: true, changes: true }],
    ["log --name-status --no-merges --first-parent", { options: ["--name-status", "--no-merges", "--first-parent"] }],
    ["log --numstat --shortstat --merges", { options: ["--numstat", "--shortstat", "--merges"] }],
    ["log --stat", { options: ["--stat=10000,9900", "--stat-graph-width=20"] }],
    ["log -p -U0 -w -M -C", { options: ["--patch", "--unified=0", "--ignore-all-space", "-M", "-C"] }],
    ["log -M90% --word-diff", { options: ["-M90%", "--word-diff=plain"] }],
    ["log --reverse --follow -- a.ts", { reverse: true, follow: true, after: ["a.ts"], options: ["--follow"] }],
    ["log -L 10,20:src/a.ts", { ranges: [{ range: "10,20", path: "src/a.ts" }] }],
    ["log -L:main:src/a.ts", { ranges: [{ range: ":main", path: "src/a.ts" }] }],
    ["show HEAD~2 --stat", { before: ["HEAD~2"], command: "show" }],
    ["diff a1b2c3d..HEAD -- src", { before: ["a1b2c3d..HEAD"], after: ["src"] }],
    ["blame -L 10,+5 -w -M -C a.ts", { ranges: [{ range: "10,+5", path: "" }], options: ["-w", "-M", "-C"] }],
    ["shortlog -sn", { summary: true, numbered: true }],
    ["log --all --max-parents=0", { everyBranch: true, options: ["--max-parents=0"] }],
    ["log --date=format:%Y-%m --submodule=short --no-abbrev", { options: ["--date=format:%Y-%m"] }],
    ["show --stat --stat-count=40 --dirstat=files,0", { options: ["--stat=10000,9900", "--stat-graph-width=20", "--stat-count=40", "--dirstat=files,0"], contents: true }],
    ["shortlog -s --group=format:%cd --date=format:%Y-%m", { summary: true, group: [{ field: "cd", pad: 0 }], options: ["--date=format:%Y-%m"] }],
    ["rev-list --count --no-merges HEAD -- src", { command: "rev-list", count: true, options: ["--no-merges"], before: ["HEAD"], after: ["src"] }],
    ["blame --date=iso a.ts", { time: true, options: [] }],
    ["shortlog -s -n --no-merges", { summary: true, numbered: true, options: ["--no-merges"] }],
  ])("%s", (line, read) => expect(readGit(line)).toMatchObject(read));

  it.each([
    ["shortlog -sne", { summary: true, numbered: true, options: [] }, "by name"],
    ["blame -e a.ts", { before: ["a.ts"], options: [] }, "by name"],
    ["log --oneline --decorate", { short: true, options: [] }, "no other branch"],
    ["log --raw", { options: ["--name-status"], contents: false }, "--name-status"],
  ])("taken, saying what it is here: %s", (line, read, note) => {
    const ask = readGit(line);
    expect(ask).toMatchObject(read);
    expect([...ask.notes].join()).toContain(note);
  });

  // Each goes round what is allowed in a way of its own.
  it.each([
    "log --output=x", "log --output x", "diff --output=x", "show -ox", "log --ext-diff", "log --textconv", "diff --no-index a b", "log --binary", "log -p -a", "log --text", "log --full-index",
    "log --graph", "log --color=always", "log --show-signature", "log --mailmap", "log --use-mailmap", "log --exclude=x", "log --glob=refs/*", "log --stdin", "log --walk-reflogs", "log -g",
    "log --onel", "log --name-stat", "log --auth=x", "log --outpu=x", "log --invert-grep --grep=x", "log -O x", "log -Ox", "log --pickaxe-all -Sx", "log --pickaxe-regex -Sx", "log --find-object=abc1234", "log --notes", "log -P --grep=x", "log --encoding=utf-8", "log --committer=x",
    "shortlog --format=%ae", "blame --contents x a.ts", "blame -S revs a.ts", "blame --porcelain a.ts", "blame --ignore-revs-file=x a.ts", "log --name-only=x",
  ])("refused by its name, with what can be used: %s", (line) => expect(why(line)).toMatch(/not used here.*you can use /s));

  it.each([
    ["-c alias.x=!sh log", "only log, show, diff, blame, shortlog"],
    ["--git-dir=/etc log", "only log"],
    ["-C /etc log", "only log"],
    ["--exec-path=x log", "only log"],
    ["grep x", "code_grep"],
    ["cat-file -p HEAD", "only log"],
    ["log -n x", 'a number, not "x"'],
    ["log -n", "its value is missing"],
    ["log --since=whenever", "a day as"],
    ["log -U--output=x", "a number"],
    ["log -M--output=x", "a percentage"],
    ["log --word-diff=color", "plain or porcelain"],
    ["log --diff-filter='A --output=x'", "letters"],
    ["log --date=format:%s", "not"],
    ["log -L 1,2:a.ts:../b", "taken"],
    ["log -L nonsense", "lines of a file"],
    ["log -L '/x/,/y/:a.ts'", "lines of a file"],
    ["log -Sa -Gb", "one -S or -G"],
    ["log --date=format:%999999Y", "not"],
    ["log --date=format:%Y%n", "not"],
    ["log --submodule=x", "short"],
    ["show --dirstat=files,--output=x", "--dirstat"],
    ["show --stat-count=x", "a number"],
    ["shortlog --group=trailer:co-authored-by", "--group: author, committer or a format"],
    ["shortlog --group=author --group=committer", "one --group"],
    ["rev-list HEAD", "only with --count"],
    ["rev-list --count --objects HEAD", "not used here"],
    ["blame --date=x a.ts", "--date"],
  ])("%s", (line, said) => expect(why(line)).toContain(said));

  it.each(["%ae", "%aE", "%al", "%aL", "%ce", "%cE", "%cl", "%cL"])("%s is an address: never shown, and said", (f) => {
    const read = readGit(`log --format='%h ${f}'`);
    expect(read.format).toEqual([{ field: "h", pad: 0 }, { text: " " }, { text: "(email)" }]);
    expect([...read.notes].join()).toContain("never shown");
  });
  it("%d names nothing: no other branch is kept here", () => expect([...readGit("log --format='%h%d'").notes].join()).toContain("no other branch"));
  it.each(["%N", "%GG", "%(trailers)", "%(describe)", "%x00", "%w(10)", "%+b", "%-b", "%<|(20)%an", "%m", "%gE", "%e"])("%s isn't one this reads", (f) => expect(why(`log --format='${f}'`)).toMatch(/--format/));

  it.each([
    "log -E --author='((a{1,200}){1,200}){1,50}'",
    "log -E --grep='(((a{1,100}){1,100}){1,100}){1,100}'",
    "log --grep='\\(\\(a\\{1,200\\}\\)\\{1,200\\}\\)\\{9\\}'",
    "log --grep='a\\{9\\}' -E --author='(a{99}){99}'",
    "log -G '(x{300}){300}'",
    "log -G '(x{99,}){99}'",
    `log -G '${"(".repeat(40)}a${"+)".repeat(40)}'`,
    "log -G 'a{32767}'",
    "log -G '[]{}]{9999}'",
    "log -G 'a{99}{99}'",
    "log -L ':\\(a\\{99\\}\\)\\{99\\}:a.ts'",
    "blame -L ':\\(a\\{99\\}\\)\\{99\\}' a.ts",
    "blame -L '/\\(a\\{99\\}\\)\\{99\\}/' a.ts",
    "shortlog -E --author='(a{99}){99}'",
  ])("a pattern git would need gigabytes for: %s", (line) => expect(why(line)).toMatch(/^(--author|--grep|-G|-L): .*repeats.*write/));

  it.each(["log -G '(a.*)(b.*)\\2'", "log --grep='\\(a*\\)\\1'", "blame -L ':\\(a*\\)\\1' a.ts"])("nor what a group found, again: %s", (line) => expect(why(line)).toContain("write the text itself"));

  it.each([
    "log -E --author='[a-z.]{2,40}@example'",
    "log --author='a{99}{99}'",
    "log --grep='((a{99}){99}){99}'",
    "log -F -E -F --grep='((a{99}){99}){99}'",
    "log -G '^[0-9a-f]{40}$'",
    "log -G 'function \\w+\\([^)]{0,200}\\)'",
    "log -G '(\\w+\\.)+(get|set)[A-Z]\\w+ *= *(new +)?'",
    "log -G '[{][^}]{1,300}[}]'",
    "log -G '(\\d{1,3}\\.){3}\\d{1,3}'",
    "log -S '((a{99}){99}){99}'",
    "blame -L ':main' a.ts",
  ])("one a person writes: %s", (line) => expect(why(line)).toMatch(/^taken/));

  it("a format as its pieces", () => {
    expect(piecesOf("%h%x09%<(10)%aN%n100%%")).toEqual([{ field: "h", pad: 0 }, { text: "\t" }, { field: "an", pad: 10 }, { text: "\n" }, { text: "100" }, { text: "%" }]);
    expect(readGit("log --abbrev-commit --format='%H'").format).toEqual([{ field: "h", pad: 0 }]);
  });
});

it.each<[string, boolean]>([
  ["log -Sx", true],
  ["log -Gx -- a.ts", true],
  ["log -L1,2:a.ts", false],
  ["log -p -- src/a.ts", false],
  ["log -p -- src", false],
  ["log -p -n 9000 -- src", true],
  ["log -p -n 9000 -- src/a.ts src/b.ts", false],
  ["log -p -n 9000 -- src/a.ts src", true],
  // The whole of it, written as a path.
  ["log -p -n 9000 -- .", true],
  ["log -p -n 9000 -- '*.ts'", true],
  // Without a number, a page of commits.
  ["log -p", false],
  ["log -p --skip 1000", true],
  ["log --stat -n 200", false],
  ["log --stat -n 1000", false],
  ["log --stat -n 1001", true],
  // Every file of each commit, looked at for a copy.
  ["log --stat -C -C -n 1000", true],
  ["log --stat -C -C -n 50", false],
  ["log -p -n 5", false],
  ["log --stat", false],
  ["log --follow -- a.ts", false],
  ["log -n 500", false],
  ["log", false],
  ["show HEAD", false],
  ["diff a1b2c3d", false],
  ["blame a.ts", false],
  ["blame -C -C -C a.ts", true],
  ["shortlog -sn", false],
])("%s goes through a lot: %s", (line, heavy) => expect(isHeavy(readGit(line))).toBe(heavy));

it.each([
  ["a(b)", false, "a\\(b\\)"],
  ["a\\(b\\|c\\)", false, "a(b|c)"],
  ["a(b|c)+", true, "a(b|c)+"],
  ["\\<fix\\>", false, "\\bfix\\b"],
  ["[]a\\]x", false, "[\\]a\\\\]x"],
  ["a\\.b", false, "a\\.b"],
])("grep's %s for ripgrep", (pattern, extended, rust) => expect(asRust(pattern, extended)).toBe(rust));
