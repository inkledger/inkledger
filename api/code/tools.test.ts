import { describe, expect, it } from "vitest";
import { callWithin, foldersAsked, parseCodeCall, partOf, type CodeCallName } from "./tools";

const call = (tool: CodeCallName, args: unknown) => {
  const c = parseCodeCall(tool, args);
  if (!c.ok) throw new Error(c.error);
  return c.call;
};

describe("a call as one repository is asked it", () => {
  const shop = { folder: "shop", aliases: ["store"] };
  it.each<[CodeCallName, object, object]>([
    ["glob", { pattern: "/inkledger/shop/src/**" }, { pattern: "./src/**", path: "" }],
    ["glob", { pattern: "/inkledger/*/a.ts" }, { pattern: "./a.ts" }],
    ["glob", { pattern: "/inkledger/other/a.ts" }, { pattern: "/inkledger/other/a.ts" }],
    ["grep", { pattern: "x", path: "/inkledger/store/src/", glob: "/inkledger/shop/src/*.ts" }, { path: "src", glob: "/src/*.ts" }],
    ["grep", { pattern: "x", output_mode: "content", head_limit: 10, offset: 20 }, { head_limit: 30, offset: 0 }],
    ["read", { files: [{ file_path: "/inkledger/shop/a.ts" }, { file_path: "/inkledger/other/b.ts" }] }, { files: [{ file_path: "a.ts" }] }],
    ["git", { command: "log -S /inkledger/shop/a --grep '/inkledger/shop/b' -- /inkledger/shop/src" }, { command: "log -S /inkledger/shop/a --grep /inkledger/shop/b -- src" }],
    ["git", { command: "show HEAD:/inkledger/store/a.ts" }, { command: "show HEAD:a.ts" }],
    ["git", { command: "log -L1,2:/inkledger/shop/a.ts" }, { command: "log -L1,2:a.ts" }],
    ["git", { command: "log -- /inkledger/shop" }, { command: "log -- ." }],
    ["git", { command: "log | head" }, { command: "log | head" }],
  ])("%s %j", (tool, args, within) => expect(callWithin(call(tool, args), shop).args).toMatchObject(within));
});

it.each<[string, string[] | null]>([
  ["log", null],
  ["log -S /inkledger/shop/a", null],
  ["log -- /inkledger/shop/src /inkledger/lib", ["shop", "lib"]],
  ["blame HEAD -- /inkledger/shop/a.ts", ["shop"]],
  ["show HEAD:/inkledger/shop/a.ts", ["shop"]],
])("the repositories git %s names", (command, folders) => expect(foldersAsked(call("git", { command }))).toEqual(folders));

describe("the parts of an answer", () => {
  const whole = (text: string, size: number) => {
    const { parts } = partOf(text, 1, size);
    return Array.from({ length: parts }, (_, i) => partOf(text, i + 1, size).text);
  };
  it("cut between lines, never inside a character, nothing lost", () => {
    expect(whole("ab\ncd\nef", 3)).toEqual(["ab\n", "cd\n", "ef"]);
    for (const text of ["a😀😀😀b", "😀".repeat(9), "\n\n\n\n", "x\n😀y"])
      for (const size of [2, 3, 4, 5]) {
        const parts = whole(text, size);
        expect(parts.join("")).toBe(text);
        expect(parts.every((p) => p.length > 0 && !/^[\udc00-\udfff]/.test(p))).toBe(true);
      }
  });
});
