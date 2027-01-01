import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { accountsAfter, accountsIn, afterSql, accountsSaid, namedIn, namesGiven, turnOffNamedSql, turnOffSql, type HeldAccount } from "../scripts/lib/restore-accounts.mjs";

/** Who is on after a dump takes the database's place (scripts/lib/restore-accounts.mjs): what its SQL does to a real dump is scripts/restore-access.ts. */
const someone = (id: number, o: Partial<HeldAccount> = {}): HeldAccount => ({ id, createdAt: id * 10, username: `u${id}`, on: true, owner: false, password: "p", ...o });
const ids = (list: readonly HeldAccount[]) => list.map((a) => a.id);

describe("accountsIn", () => {
  const dump = (rows: string) => `--\n-- Data for Name: users\n--\n\nCOPY public.users (id, display_name, username, password_hash, role, disabled_at, created_at) FROM stdin;\n${rows}\\.\n\n-- done\n`;
  it("reads each account by the dump's own columns, whatever text they hold", () => {
    const read = accountsIn(dump("1\tA\\tB\\nC\tann\thash\tadmin\t\\N\t100\n2\tX\t\\N\t\\N\tmember\t7\t200\n3\tback\\\\slash\ta\\\\b\t\\N\tmember\t\\N\t300\n"));
    const md5 = (s: string) => createHash("md5").update(s).digest("hex");
    expect(read).toEqual([
      { id: 1, createdAt: 100, username: "ann", on: true, owner: true, password: md5("hash") },
      { id: 2, createdAt: 200, username: null, on: false, owner: false, password: md5("") },
      { id: 3, createdAt: 300, username: "a\\b", on: true, owner: false, password: md5("") },
    ]);
    expect(accountsIn(dump(""))).toEqual([]);
  });
  it("throws for a dump without a users table, or cut short: never read as nobody", () => {
    expect(() => accountsIn("-- nothing here\n")).toThrow("no users table");
    expect(() => accountsIn(dump("1\tA\tann\th\tadmin\t\\N\t100\n").split("\\.")[0])).toThrow("half way");
  });
});

describe("accountsAfter", () => {
  const boss = someone(1, { owner: true });
  it("on only who is on in both; an account is its id and when it was made, not its name", () => {
    const after = accountsAfter([boss, someone(2), someone(3, { username: "old-name" }), someone(4), someone(5, { on: false }), someone(6)], [boss, someone(2, { on: false }), someone(3, { username: "new-name", on: false }), someone(5), someone(6, { createdAt: 999 }), someone(7)]);
    expect(after).toMatchObject({ known: true, refused: null });
    // 2 and 3 turned off, 4 erased, 6 someone else's id now; 5 was off already in the dump.
    expect(ids(after.off)).toEqual([2, 3, 4, 6]);
  });
  it("names whose password is the old one, and who is an owner again, among those left on", () => {
    const after = accountsAfter([boss, someone(2), someone(3, { owner: true }), someone(4, { owner: true })], [boss, someone(2, { password: "new" }), someone(3), someone(4, { on: false, password: "new" })]);
    expect([ids(after.off), ids(after.oldPassword), ids(after.ownerAgain)]).toEqual([[4], [2], [3]]);
    expect(accountsSaid(after)?.split("\n")).toEqual([expect.stringMatching(/Kept off.*: u4\. /), expect.stringMatching(/password is the dump's again.*: u2\. /), expect.stringMatching(/Owner again.*: u3\. /), expect.stringContaining("makes no account by itself")]);
    expect(accountsSaid({ ...accountsAfter([boss], [boss]), makesAccounts: true })).toBeNull();
  });
  it.each([["it doesn't answer", null], ["it is empty", []], ["it is another server's", [someone(1, { createdAt: 5 })]]])("a database that can't say (%s): refused until someone does", (_, now) => {
    expect(accountsAfter([boss, someone(2)], now)).toMatchObject({ known: false, refused: "who", off: [] });
    const after = accountsAfter([boss, someone(2)], now, (a) => a.id === 2);
    expect([after.refused, ids(after.off)]).toEqual([null, [2]]);
    expect(accountsSaid(after)).toContain("Nothing here could say");
    expect(accountsAfter([boss, someone(2)], now, () => false)).toMatchObject({ refused: null, off: [] });
  });
  it("what an administrator says adds to what the database knows, never takes from it", () => {
    expect(ids(accountsAfter([boss, someone(2), someone(3)], [boss, someone(2, { on: false }), someone(3)], (a) => a.id === 3).off)).toEqual([2, 3]);
    expect(ids(accountsAfter([boss, someone(2)], [boss, someone(2, { on: false })], () => false).off)).toEqual([2]);
  });
  it("the data is older than an account of the dump (a restore undone): it can't say of that one, and asks", () => {
    // Zoe came after the backup restored by mistake: the data here never had her, and gave no id as high as hers.
    const zoe = someone(7, { owner: true });
    const now = [someone(1, { last: 4 }), someone(2, { on: false, last: 4 })];
    const dump = [someone(1), someone(2), someone(3), zoe];
    const first = accountsAfter(dump, now);
    expect([first.refused, ids(first.ask), ids(first.off)]).toEqual(["who", [7], [2, 3]]);
    expect(accountsAfter(dump, now, () => false)).toMatchObject({ refused: null, off: [{ id: 2 }, { id: 3 }], oldPassword: [], ownerAgain: [] });
    expect(accountsAfter(dump, now, (a) => a.id === 7).refused).toBe("owner");
  });
  it("no owner left on: refused; a dump with nobody in it has nothing to ask", () => {
    expect(accountsAfter([boss, someone(2)], [{ ...boss, on: false }, someone(2)]).refused).toBe("owner");
    expect(accountsAfter([boss], null, () => true).refused).toBe("owner");
    expect(accountsAfter([], null)).toMatchObject({ refused: null, off: [] });
  });
});

describe("what goes into psql", () => {
  it("turns accounts off by number alone", () => {
    expect(turnOffSql([])).toBe("");
    expect(turnOffSql([{ id: 2 }, { id: 3 }])).toMatch(/disabled_at IS NULL AND id IN \(2, 3\);\n$/);
    expect(() => turnOffSql([{ id: Number("2); DROP") }])).toThrow();
  });
  it("a provider is on only if it is now, by number alone; none makes accounts by itself, but after an update's rollback", () => {
    const provider = (id: number, on = true) => ({ id, createdAt: id * 10, name: `P${id}`, on });
    const after = accountsAfter([someone(1)], [{ ...someone(1), providers: [provider(1), provider(2, false)] }]);
    expect(afterSql(after)).toMatch(/identity_providers SET disabled_at = .*, enforced = 0 WHERE .* AND \(id, created_at\) NOT IN \(\(1, 10\)\);/);
    expect(afterSql(after)).toContain("SET jit_enabled = 0");
    expect(accountsSaid(after)).toContain("kept off: P2");
    expect(afterSql({ ...after, makesAccounts: true })).not.toContain("jit_enabled");
    expect(afterSql(accountsAfter([someone(1)], [{ ...someone(1), providers: [] }]))).toContain("WHERE disabled_at IS NULL;");
    // Another server's: nobody can say which are off; accounts are asked about.
    expect(afterSql(accountsAfter([someone(1)], null, () => false))).not.toContain("SET disabled_at");
    expect(() => afterSql({ ...after, providers: [{ ...provider(1), createdAt: Number("x") }] })).toThrow();
  });
  it("--keep-off: names with commas, or none; nothing that could be SQL; a name the dump doesn't have is an error", () => {
    expect([namesGiven("Ann, bob"), namesGiven("none")]).toEqual([["ann", "bob"], []]);
    for (const bad of ["", ",", "none,ann", "a'b", 'a"b', "a b", "a\\b", "$$", "a;b"]) expect(() => namesGiven(bad), bad).toThrow("--keep-off");
    const pick = namedIn([someone(1), someone(2, { username: null })], ["u1", "#2"]);
    expect([pick(someone(1)), pick(someone(2, { username: null })), pick(someone(3))]).toEqual([true, true, false]);
    expect(() => namedIn([someone(1)], ["u1", "gone"])).toThrow("gone");
    expect(turnOffNamedSql(["ann"])).toContain("IN ('ann')");
    expect(turnOffNamedSql([])).not.toContain("UPDATE");
  });
  it("the command for a dump loaded by hand fails in psql too until it is told who stays off", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, "../scripts/end-access.mjs"), ...args], { encoding: "utf8" });
    for (const args of [[], ["--keep-off"], ["--keep-off", "a'b"], ["--keep-off", "ann", "bob"]]) {
      const r = run(...args);
      expect([r.status, r.stdout.includes("RAISE EXCEPTION 'Not done"), r.stdout.includes("DELETE")], args.join(" ")).toEqual([2, true, false]);
    }
    const ok = run("--keep-off", "ann");
    expect([ok.status, ok.stdout.includes("DELETE FROM public.sessions"), ok.stdout.includes("IN ('ann')")]).toEqual([0, true, true]);
  });
});
