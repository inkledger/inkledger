// The code tools of the Desk's chat (docs/work/desk.md, batch 4d): paths confined to a
// repository, globs, the arguments a model sends, and what each result reads like.
import { describe, expect, it } from "vitest";
import { TOOL_RESULT_CHARS, formatToolResult, globMatch, isPrivateName, parseToolArgs, pathDenied, repoPathParts } from "./codeTools";

describe("isPrivateName", () => {
  it("secrets and version-control folders are private; examples and ordinary files are not", () => {
    for (const name of [".git", ".hg", ".svn", ".ssh", ".env", ".env.local", ".env.production", "server.pem", "app.key", "cert.p12", "store.pfx", "release.jks", "app.keystore", "id_rsa", "id_ed25519", ".npmrc", ".netrc", ".pypirc", ".git-credentials", "ID_RSA", ".envrc", ".pgpass", ".htpasswd", "credentials.json", "terraform.tfstate", "prod.tfstate.backup", "key.p8", "vault.gpg", ".docker", ".kube", ".azure"])
      expect(isPrivateName(name), name).toBe(true);
    for (const name of [".env.example", ".env.sample", ".env.template", "id_rsa.pub", "keys.ts", "monkey.kt", ".gitignore", "env.ts", "README.md", "secrets.ts", "credentials.ts"])
      expect(isPrivateName(name), name).toBe(false);
  });
});

describe("repoPathParts", () => {
  it("a path inside the repository, in its segments", () => {
    expect(repoPathParts("")).toEqual([]);
    expect(repoPathParts(".")).toEqual([]);
    expect(repoPathParts("src/app/Main.kt")).toEqual(["src", "app", "Main.kt"]);
    expect(repoPathParts("./src//app/")).toEqual(["src", "app"]);
    // Windows separators read as separators.
    expect(repoPathParts("src\\app\\Main.kt")).toEqual(["src", "app", "Main.kt"]);
  });

  it("refuses absolute paths, home, drive letters, UNC and ..", () => {
    for (const bad of ["/etc/passwd", "\\etc", "C:\\Windows", "c:/x", "\\\\server\\share", "~/x", "~", "..", "../x", "src/../../x", "src\\..\\..", "a/./../b", "x\0y", "file.txt:stream"])
      expect(repoPathParts(bad), bad).toBeNull();
  });
});

describe("globMatch", () => {
  it("reads every alternative of a brace, nested ones and those with a folder", () => {
    expect(globMatch("{fixtures/**/*.sql,*.csv}", "dump.csv")).toBe(true);
    expect(globMatch("{fixtures/**/*.sql,*.csv}", "fixtures/x/seed.sql")).toBe(true);
    expect(globMatch("{a,{b,c},d}", "d")).toBe(true);
    expect(globMatch("{a,{b,c},d}", "c")).toBe(true);
    expect(globMatch("{fixtures/**/*.sql,*.csv}", "data/dump.csv")).toBe(false);
  });

  it("a glob without a slash matches the file name anywhere", () => {
    expect(globMatch("*.kt", "src/app/Main.kt")).toBe(true);
    expect(globMatch("*.kt", "src/app/Main.java")).toBe(false);
    expect(globMatch("Main.?t", "a/Main.kt")).toBe(true);
  });

  it("with a slash, the whole path; ** crosses folders, * does not", () => {
    expect(globMatch("src/**/*.ts", "src/a/b/c.ts")).toBe(true);
    expect(globMatch("src/**/*.ts", "src/c.ts")).toBe(true);
    expect(globMatch("src/*.ts", "src/a/c.ts")).toBe(false);
    expect(globMatch("{src,lib}/*.ts", "lib/c.ts")).toBe(true);
    // Regex characters are literal.
    expect(globMatch("a+b.(x)", "a+b.(x)")).toBe(true);
    expect(globMatch("a+b.(x)", "aab.(x)")).toBe(false);
  });

  it("answers at once however many alternatives match the same name", () => {
    const start = performance.now();
    expect(globMatch("{*,*}".repeat(15) + "#", "aaaa")).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
    expect(globMatch("{*,*}".repeat(39) + "#", "a".repeat(400))).toBe(false);
  });

  it("reads case, empty alternatives and odd braces as before", () => {
    expect(globMatch("*.TS", "src/a.ts")).toBe(true);
    expect(globMatch("a{,.b}", "a")).toBe(true);
    expect(globMatch("a{,.b}", "a.b")).toBe(true);
    expect(globMatch("{*a,b}c", "xbc")).toBe(false);
    expect(globMatch("a},b", "a},b")).toBe(true);
    expect(globMatch("{a,b", "a")).toBe(false);
    expect(globMatch("**", "a.ts")).toBe(true);
    expect(globMatch("a/**", "a/b/c")).toBe(true);
    expect(globMatch("**/b", "ab")).toBe(false);
    expect(globMatch("", "a")).toBe(false);
  });

  it("answers at once for a path that doesn't fit, however many wildcards follow each other", () => {
    const start = performance.now();
    expect(globMatch("**?".repeat(8) + "/#", "a".repeat(26))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
    expect(globMatch("**?".repeat(40) + "/#", "a".repeat(400))).toBe(false);
  });
});

describe("parseToolArgs", () => {
  it("reads what models send: numbers and booleans as strings, defaults filled", () => {
    expect(parseToolArgs("read", { repo: "app", path: "a.ts", from: "10", to: 20 })).toEqual({ ok: true, args: { repo: "app", path: "a.ts", from: 10, to: 20 } });
    expect(parseToolArgs("grep", { repo: 0, query: "APP-400", regex: "false" })).toEqual({ ok: true, args: { repo: 0, query: "APP-400", regex: false } });
    expect(parseToolArgs("git_log", { repo: "app", grep: "APP-400" })).toMatchObject({ ok: true, args: { limit: 10 } });
    expect(parseToolArgs("ls", { repo: "app" })).toEqual({ ok: true, args: { repo: "app", path: "" } });
  });

  it("refuses what can't be run, saying why", () => {
    expect(parseToolArgs("grep", { repo: "app" })).toMatchObject({ ok: false });
    expect(parseToolArgs("git_show", { repo: "app", commit: "HEAD; rm -rf /" })).toMatchObject({ ok: false });
    expect(parseToolArgs("git_show", { repo: "app", commit: "--output=/tmp/x" })).toMatchObject({ ok: false });
    expect(parseToolArgs("git_show", { repo: "app", commit: "1a2B3c4" })).toMatchObject({ ok: true });
    expect(parseToolArgs("read", { repo: "app", path: "a", from: 0 })).toMatchObject({ ok: false });
    expect(parseToolArgs("git_log", { repo: "app", limit: 500 })).toMatchObject({ ok: false });
  });
});

describe("find", () => {
  it("takes a glob and an optional folder", () => {
    expect(parseToolArgs("find", { repo: "app", pattern: "**/*Inventory*" })).toEqual({ ok: true, args: { repo: "app", pattern: "**/*Inventory*", path: "" } });
    expect(parseToolArgs("find", { repo: "app" })).toMatchObject({ ok: false });
    expect(formatToolResult("find", { paths: ["src/Inventory.kt", "src/InventoryService.kt"], truncated: true })).toBe("src/Inventory.kt\nsrc/InventoryService.kt\n(more matches: narrow the pattern)");
  });
});

describe("formatToolResult", () => {
  it("search hits as path:line, a file with its line numbers", () => {
    expect(formatToolResult("grep", { hits: [{ path: "src/a.kt", line: 12, text: "  val x = APP-400" }], truncated: false, files: 3 })).toContain("src/a.kt:12: val x = APP-400");
    const read = formatToolResult("read", { path: "a.kt", from: 9, to: 10, total: 40, lines: ["one", "two"] });
    expect(read).toContain("9: one\n10: two");
    expect(read).toContain("lines 9–10 of 40");
  });

  it("commits with their files; capped with a note", () => {
    const log = formatToolResult("git_log", { commits: [{ hash: "abc1234def", date: "2026-10-01", subject: "APP-400 fix stock", files: [{ status: "M", path: "src/Stock.kt" }] }] });
    expect(log).toContain("abc1234def 2026-10-01 APP-400 fix stock");
    expect(log).toContain("M src/Stock.kt");
    const long = formatToolResult("git_show", { text: "x".repeat(TOOL_RESULT_CHARS * 2), truncated: false });
    expect(long.length).toBeLessThanOrEqual(TOOL_RESULT_CHARS);
    expect(long).toMatch(/cut here/);
  });
});

describe("pathDenied", () => {
  it("a private name anywhere, a rooted glob over the whole path, a bare glob over any segment", () => {
    const deny = ["docs/internal/**", "*.sql"];
    const kept = (path: string) => pathDenied(path.split("/"), deny);
    expect(["src/.env", "a/.git/config", "docs/internal/x.md", "db/seed.sql", "deep/dir/dump.sql"].filter(kept)).toEqual(["src/.env", "a/.git/config", "docs/internal/x.md", "db/seed.sql", "deep/dir/dump.sql"]);
    expect(["src/app.ts", "docs/public/internal/x.md", ".env.example"].filter(kept)).toEqual([]);
  });
});

describe("globs read together", () => {
  // Always the same ones: a failure can be looked at again.
  let seed = 7;
  const upTo = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const one = <T,>(of: readonly T[]): T => of[upTo(of.length)];
  const several = (max: number, make: () => string, by = "") => Array.from({ length: 1 + upTo(max) }, make).join(by);
  const word = () => several(3, () => one(["a", "b", "A", ".", "é", "İ", "env", "secrets", ".key", "x+", " "]));
  const path = () => several(5, word, "/");
  const glob = (): string =>
    several(6, () => one([word, word, () => "*", () => "?", () => "**", () => "**/", () => "/", () => "**/**/", () => "***/", () => `{${several(3, () => one([word(), "*", "a/b", "", "{a,b}", "**/"]), ",")}}`, () => one(["{", "}", ","])])());

  it("say of every path what the plain reading says", () => {
    let [matched, denied] = [0, 0];
    for (let i = 0; i < 3_000; i++) {
      const g = glob();
      const deny = Array.from({ length: upTo(6) }, glob);
      for (let k = 0; k < 12; k++) {
        const p = k % 3 === 0 ? g.replace(/[*?{},]+/g, () => one(["", "a", "b/a"])) : path();
        const m = globMatch(g, p);
        if (m !== globMatchPlainly(g, p)) expect({ g, p, m }).toBe("as the plain reading");
        const d = pathDenied(p.split("/"), deny);
        if (d !== pathDeniedPlainly(p.split("/"), deny)) expect({ deny, p, d }).toBe("as the plain reading");
        matched += Number(m);
        denied += Number(d);
      }
    }
    // Neither always nor never: there was something to compare.
    for (const n of [matched, denied]) expect(n > 3_000 && n < 33_000, String(n)).toBe(true);
  });

  it("an accent is the same however it is written, on either side", () => {
    const [composed, apart] = ["donn\u00e9es", "donne\u0301es"];
    for (const [rule, there] of [[composed, apart], [apart, composed]]) {
      expect(pathDenied([there, "x.txt"], [`${rule}/**`])).toBe(true);
      expect(pathDenied(["a", there], [rule])).toBe(true);
      expect(globMatch(`**/${rule}/*.txt`, `a/${there}/x.txt`)).toBe(true);
    }
    expect(globMatch("donn?es", apart)).toBe(true);
    expect(pathDenied(["donnees", "x.txt"], [`${composed}/**`])).toBe(false);
  });

  it("any number of files, whatever is repeated in the glob", () => {
    // One step at a time for each file, these took minutes.
    const glob = "**/".repeat(98) + "zz";
    let found = 0;
    for (let i = 0; i < 100_000; i++) found += Number(globMatch(glob, `src/main/java/com/acme/shop/orders/m${i % 100}/OrderServiceFactory${i}.java`));
    expect(found).toBe(0);
    expect(globMatch(glob, "a/b/zz")).toBe(true);
  });
});

// globMatch and pathDenied as they were before the globs were read together: the plain reading, one glob
// and one path at a time, to compare with.

/** A place in a glob: where it goes without reading (`free`), and on which character (null: any; "notSlash": any but "/"). */
type GlobStep = { free: number[]; on: { reads: string | null; to: number }[] };

/** A glob as steps from the first to the last; null for one whose brace never closes (it matches nothing). */
function globSteps(glob: string): GlobStep[] | null {
  const steps: GlobStep[] = [{ free: [], on: [] }];
  const next = (from?: number): number => {
    steps.push({ free: [], on: [] });
    if (from !== undefined) steps[from].free.push(steps.length - 1);
    return steps.length - 1;
  };
  const read = (from: number, reads: GlobStep["on"][number]["reads"], to = next()): number => {
    steps[from].on.push({ reads, to });
    return to;
  };
  /** Any number of them: a step of its own that stays where it is. */
  const many = (from: number, reads: null | "notSlash"): number => {
    const loop = next(from);
    return read(loop, reads, loop);
  };
  const braces: { start: number; ends: number[] }[] = [];
  let at = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const brace = braces.at(-1);
    if (ch === "*" && glob[i + 1] === "*") {
      const loop = many(at, null);
      if (glob[i + 2] === "/") {
        // `**/` also matches no folder at all.
        const after = read(loop, "/");
        steps[at].free.push(after);
        at = after;
        i += 2;
      } else {
        at = next(loop);
        i += 1;
      }
    } else if (ch === "*") at = next(many(at, "notSlash"));
    else if (ch === "?") at = read(at, "notSlash");
    else if (ch === "{") {
      braces.push({ start: at, ends: [] });
      at = next(at);
    } else if (ch === "," && brace) {
      brace.ends.push(at);
      at = next(brace.start);
    } else if (ch === "}" && brace) {
      braces.pop();
      const join = next(at);
      for (const end of brace.ends) steps[end].free.push(join);
      at = join;
    } else at = read(at, ch.toLowerCase());
  }
  // The last place is the last step, reached from wherever the glob ended.
  next(at);
  return braces.length > 0 ? null : steps;
}

/** Globs read lately: the same few are asked of every file of a repository. */
const readGlobs = new Map<string, GlobStep[] | null>();
const GLOBS_KEPT = 200;
function stepsOf(glob: string): GlobStep[] | null {
  const known = readGlobs.get(glob);
  if (known !== undefined) return known;
  if (readGlobs.size >= GLOBS_KEPT) readGlobs.clear();
  const steps = globSteps(glob);
  readGlobs.set(glob, steps);
  return steps;
}

/** The places reached from these without reading anything, themselves included. */
function reached(steps: GlobStep[], from: Iterable<number>): Set<number> {
  const all = new Set(from);
  // A set read while it grows gives the places added too.
  for (const s of all) for (const to of steps[s].free) all.add(to);
  return all;
}


const denyGlob = (glob: string): string => glob.trim().replace(/\/+$/, "");

/**
 * Whether a repository path (its segments) is kept from whoever reads: a private name in any
 * segment, or a deny glob over it or over a folder it is in (with a slash, from the root; without,
 * any one segment). The one rule every reader applies.
 */
function pathDeniedPlainly(parts: readonly string[], deny: readonly string[]): boolean {
  if (parts.some(isPrivateName)) return true;
  const here = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return deny.some(raw => {
    const g = denyGlob(raw);
    return g !== "" && (g.includes("/") ? here.some(p => globMatchPlainly(g, p)) : parts.some(s => globMatchPlainly(g, s)));
  });
}

/**
 * A glob over repository paths (`/` separated): `*` and `?` within a segment, `**` across
 * segments, `{a,b}` alternatives (nested too). Without a slash it matches the file name
 * anywhere. The same reading as glob_regex in src-tauri/src/code.rs. Every way through the glob
 * is followed at once, so the time grows with its length times the path's, whatever it holds.
 */
function globMatchPlainly(glob: string, path: string): boolean {
  const steps = stepsOf(glob);
  if (!steps) return false;
  const target = glob.includes("/") ? path : (path.split("/").pop() ?? path);
  let here = reached(steps, [0]);
  for (let i = 0; i < target.length && here.size > 0; i++) {
    const ch = target[i].toLowerCase();
    const then: number[] = [];
    for (const s of here) for (const { reads, to } of steps[s].on) if (reads === null || (reads === "notSlash" ? ch !== "/" : reads === ch)) then.push(to);
    here = reached(steps, then);
  }
  return here.has(steps.length - 1);
}
