import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_FILES, refusedIn } from "../scripts/deploy/package-plan.mjs";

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

  it("install.sh is valid sh", () => {
    expect(spawnSync("sh", ["-n", join(ROOT, "scripts/deploy/install.sh")], { encoding: "utf8" }).stderr).toBe("");
  });
});
