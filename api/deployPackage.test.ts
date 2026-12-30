import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_FILES, refusedIn, releaseOf } from "../scripts/deploy/package-plan.mjs";

const ROOT = join(import.meta.dirname, "..");
const read = (f: string): string => readFileSync(join(ROOT, f), "utf8");

describe("deploy package", () => {
  it("carries every module its scripts import", () => {
    for (const f of PACKAGE_FILES) {
      expect(existsSync(join(ROOT, f)), f).toBe(true);
      if (!f.endsWith(".mjs")) continue;
      for (const [, still, late] of read(f).matchAll(/from "(\.[^"]+)"|import\("(\.[^"]+)"\)/g)) {
        expect(PACKAGE_FILES).toContain(normalize(join(dirname(f), still ?? late ?? "")));
      }
    }
  });

  it("refuses settings, keys and dumps, not the example", () => {
    expect(refusedIn(PACKAGE_FILES)).toEqual([]);
    const bad = [".env", "deploy/.env.prod", "a/server.key", "x.pem", "prod.env", "db.dump"];
    expect(refusedIn(bad)).toEqual(bad);
  });

  it("the example has every setting install.sh asks for, with no secret in it", () => {
    const example = read("scripts/deploy/env.example");
    const asked = /for key in ([A-Z_ ]+); do/.exec(read("scripts/deploy/install.sh"))?.[1]?.split(" ") ?? [];
    expect(asked.length).toBeGreaterThan(5);
    for (const key of asked) expect(example, key).toMatch(new RegExp(`^${key}=`, "m"));
    for (const key of ["POSTGRES_PASSWORD", "SESSION_SECRET", "CREDENTIALS_KEY", "BACKUP_KEY"]) expect(example).toMatch(new RegExp(`^${key}=$`, "m"));
  });

  describe("says it is a release only when GitHub does", () => {
    const commit = "a".repeat(40);
    /** GitHub with the tag on `tagged` (null: no tag) and the release answering `release`. */
    const ask = (tagged: string | null, release: number) =>
      releaseOf({
        version: "1.2.3",
        commit,
        fetch: url => {
          if (url.endsWith("/commits/v1.2.3")) return Promise.resolve(new Response(tagged ?? "", { status: tagged === null ? 422 : 200 }));
          if (url.endsWith("/releases/tags/v1.2.3")) return Promise.resolve(new Response("{}", { status: release }));
          return Promise.reject(new Error(`unexpected ${url}`));
        },
      });

    it("released: the tag is this commit and its release is out", async () => {
      expect(await ask(commit, 200)).toMatchObject({ released: true });
    });

    it("not released: no tag, another commit's tag, or no release yet", async () => {
      expect(await ask(null, 200)).toMatchObject({ released: false });
      expect(await ask("b".repeat(40), 200)).toMatchObject({ released: false });
      expect(await ask(commit, 404)).toMatchObject({ released: false });
    });

    it("stops when GitHub gives no answer, never a silent no", async () => {
      await expect(ask(commit, 403)).rejects.toThrow(/HTTP 403.*--released/);
      await expect(releaseOf({ version: "1.2.3", commit, fetch: () => Promise.reject(new Error("offline")) })).rejects.toThrow(/offline.*--released/);
    });

    it("the build is told, and the image takes it", () => {
      expect(read("scripts/deploy/package.mjs")).toContain("`INKLEDGER_RELEASED=${release.released ? 1 : 0}`");
      expect(read("Dockerfile")).toMatch(/^ARG INKLEDGER_RELEASED=/m);
    });
  });

  it("install.sh is valid sh", () => {
    expect(spawnSync("sh", ["-n", join(ROOT, "scripts/deploy/install.sh")], { encoding: "utf8" }).stderr).toBe("");
  });
});
