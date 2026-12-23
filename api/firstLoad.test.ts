// scripts/lib/first-load.mjs: the code the page loads first, as the smoke test's budget and bundle-size count it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { firstLoad } from "../scripts/lib/first-load.mjs";

describe("the first load", () => {
  it("is the entry and what it preloads, whatever the order of a tag's attributes; its CSS when asked", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "first-load-"));
    try {
      mkdirSync(path.join(dir, "assets"));
      writeFileSync(
        path.join(dir, "index.html"),
        '<script type="module" crossorigin src="/assets/index-AAAAAAAA.js"></script>' +
          '<link crossorigin rel="modulepreload" href="/assets/vendor-BBBBBBBB.js">' +
          '<link rel="modulepreload" crossorigin href="/assets/ui-CCCCCCCC.js">' +
          '<link rel="stylesheet" crossorigin href="/assets/index-DDDDDDDD.css">',
      );
      expect(firstLoad(dir, { css: false })).toEqual({ entry: "index-AAAAAAAA.js", files: ["index-AAAAAAAA.js", "vendor-BBBBBBBB.js", "ui-CCCCCCCC.js"] });
      expect(firstLoad(dir, { css: true }).files).toEqual(["index-AAAAAAAA.js", "vendor-BBBBBBBB.js", "ui-CCCCCCCC.js", "index-DDDDDDDD.css"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
