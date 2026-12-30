// scripts/release-publish.mjs: each platform's files added to a release that is out already.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseAssets } from "@contracts/version";
import { publish, type Release } from "../scripts/release-publish.mjs";

const V = "0.3.7";
const names = releaseAssets(V);
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-publish-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const BUILDS: Record<string, Record<string, string>> = {
  "macos-arm": { "dmg/a.dmg": "arm-dmg", "macos/inkledger.app.tar.gz": "arm", "macos/inkledger.app.tar.gz.sig": "ARM" },
  "macos-intel": { "dmg/i.dmg": "intel-dmg", "macos/inkledger.app.tar.gz": "intel", "macos/inkledger.app.tar.gz.sig": "INTEL" },
  windows: { "w-setup.exe": "exe", "w-setup.exe.sig": "WIN" },
  android: { "apk/app.apk": "apk" },
};

function built(name: string, files = BUILDS[name]): string {
  const dir = tmp();
  for (const [f, body] of Object.entries(files)) {
    const to = path.join(dir, `app-${name}`, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, body);
  }
  return dir;
}

/** A release in memory; `before` runs ahead of each upload. */
function fakeRelease(before: (name: string) => void | Promise<void> = () => {}) {
  const files = new Map<string, string>([["install.sh", "sh"]]);
  const uploads: string[] = [];
  const gh: Release = {
    publishedAt: () => Promise.resolve("2027-01-01T00:00:00Z"),
    assets: () => Promise.resolve([...files].map(([name, body]) => ({ name, sha256: createHash("sha256").update(body).digest("hex") }))),
    read: name => Promise.resolve(files.get(name) ?? ""),
    upload: async file => {
      const name = path.basename(file);
      const body = fs.readFileSync(file, "utf8");
      await before(name);
      uploads.push(name);
      files.set(name, body);
    },
  };
  const latest = () => JSON.parse(files.get(names.manifest) ?? "null") as { platforms: Record<string, { signature: string }>; files: string[] };
  return { gh, files, uploads, latest };
}

const add = (gh: Release, name: string, builtDir = built(name)) => publish({ builtDir, version: V, gh, dir: tmp() });

describe("a platform's files, added to the release", () => {
  it("one platform alone is announced alone, latest.json last", async () => {
    const r = fakeRelease();
    await add(r.gh, "windows");
    expect(r.uploads).toEqual([names.windowsSetup, `${names.windowsSetup}.sig`, names.sums, names.manifest]);
    expect(Object.keys(r.latest().platforms)).toEqual(["windows-x86_64"]);
    expect(r.latest().files).toEqual([names.windowsSetup, "install.sh"].sort());
  });

  it("the others come later, in any order, and the listing has them all", async () => {
    const r = fakeRelease();
    for (const p of ["android", "macos-intel", "windows", "macos-arm"]) await add(r.gh, p);
    const { platforms, files } = r.latest();
    expect(Object.fromEntries(Object.entries(platforms).map(([k, p]) => [k, p.signature]))).toEqual({ "darwin-aarch64": "ARM", "darwin-x86_64": "INTEL", "windows-x86_64": "WIN" });
    expect(files).toHaveLength(7);
    const sums = r.files.get(names.sums) ?? "";
    expect(sums).toContain(`${createHash("sha256").update("apk").digest("hex")}  ${names.android}\n`);
    expect(sums).toContain("  install.sh\n");
  });

  it("a file already published is never replaced by another build of it", async () => {
    const r = fakeRelease();
    await add(r.gh, "windows");
    expect(await add(r.gh, "windows", built("windows", { "w-setup.exe": "rebuilt", "w-setup.exe.sig": "OTHER" }))).toEqual([]);
    expect(r.files.get(names.windowsSetup)).toBe("exe");
    expect(r.latest().platforms["windows-x86_64"].signature).toBe("WIN");
  });

  it("an upload cut before its signature isn't announced, then done again with both of one build", async () => {
    const r = fakeRelease();
    r.files.set(names.windowsSetup, "half");
    await add(r.gh, "android");
    expect(r.latest().platforms).toEqual({});
    expect(r.latest().files).not.toContain(names.windowsSetup);
    await add(r.gh, "windows");
    expect(r.files.get(names.windowsSetup)).toBe("exe");
    expect(r.latest().files).toContain(names.windowsSetup);
  });

  it("two platforms at the same moment: the older listing never stays", async () => {
    let second: Promise<unknown> | null = null;
    const r = fakeRelease(async name => {
      // The first one is about to write its listing (Windows alone): Android comes in whole before it does.
      if (name === names.manifest && !second) {
        second = add(r.gh, "android");
        await second;
      }
    });
    await add(r.gh, "windows");
    expect(r.latest().files).toEqual(expect.arrayContaining([names.windowsSetup, names.android]));
  });

  it("all of them at once end in one full listing", async () => {
    const r = fakeRelease();
    await Promise.all(Object.keys(BUILDS).map(p => add(r.gh, p)));
    expect(r.latest().files).toHaveLength(7);
    expect(Object.keys(r.latest().platforms)).toHaveLength(3);
  });

  it("a listing that can't be written is tried again, then fails aloud", async () => {
    let failures = 2;
    const flaky = fakeRelease(name => {
      if (name === names.manifest && failures-- > 0) throw new Error("already_exists");
    });
    await add(flaky.gh, "windows");
    expect(flaky.latest().files).toContain(names.windowsSetup);
    const broken = fakeRelease(name => {
      if (name === names.manifest) throw new Error("HTTP 500");
    });
    await expect(add(broken.gh, "windows")).rejects.toThrow(/could not be settled/);
  });
});
