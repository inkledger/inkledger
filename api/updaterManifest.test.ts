// scripts/updater-manifest.mjs: the release's files, latest.json and SHA256SUMS (only a tag runs it in CI).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapUrl, releaseAssets, releaseDownloadBase } from "@contracts/version";
import { collect, release } from "../scripts/updater-manifest.mjs";
import { PUBKEY_PLACEHOLDER, releaseProblems } from "../scripts/check-release.mjs";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-release-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** What the CI jobs upload, under the paths Tauri and Gradle write them to. */
function built(files: Record<string, string>): string {
  const dir = tmp();
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

const ALL = {
  "dmg/inkledger_0.3.1_universal.dmg": "dmg",
  "macos/inkledger.app.tar.gz": "mac-archive",
  "macos/inkledger.app.tar.gz.sig": "MAC-SIG\n",
  "nsis/inkledger_0.3.1_x64-setup.exe": "exe",
  "nsis/inkledger_0.3.1_x64-setup.exe.sig": "WIN-SIG",
  "apk/app-universal-release.apk": "apk",
};

const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(ALL).filter(([n]) => n !== name));

describe("the release's files", () => {
  it("are renamed to the names the apps link, with latest.json and SHA256SUMS", () => {
    const out = tmp();
    release({ builtDir: built(ALL), outDir: out, version: "0.3.1", pubDate: "2026-12-16T00:00:00.000Z" });
    const names = releaseAssets("0.3.1");
    const listed = fs.readdirSync(out).sort();
    expect(listed).toEqual(
      [names.macDmg, names.macUpdate, `${names.macUpdate}.sig`, names.windowsSetup, `${names.windowsSetup}.sig`, names.android, names.manifest, names.sums].sort(),
    );
    // The gate's links name files that are there.
    for (const p of ["macos", "windows", "android"]) expect(listed).toContain(path.basename(bootstrapUrl(p, "0.3.1") ?? ""));
    const latest = JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8"));
    const base = releaseDownloadBase("0.3.1");
    expect(latest).toEqual({
      version: "0.3.1",
      notes: "inkledger 0.3.1",
      pub_date: "2026-12-16T00:00:00.000Z",
      platforms: {
        "darwin-aarch64": { signature: "MAC-SIG", url: base + names.macUpdate },
        "darwin-x86_64": { signature: "MAC-SIG", url: base + names.macUpdate },
        "windows-x86_64": { signature: "WIN-SIG", url: base + names.windowsSetup },
      },
    });
    const sums = fs.readFileSync(path.join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums).toHaveLength(listed.length - 1);
    expect(sums.every(l => /^[0-9a-f]{64} {2}\S+$/.test(l))).toBe(true);
  });

  it("an updater archive without its signature fails the release", () => {
    const unsigned = without("nsis/inkledger_0.3.1_x64-setup.exe.sig");
    expect(() => release({ builtDir: built(unsigned), outDir: tmp(), version: "0.3.1" })).toThrow(/no \.sig/);
    expect(() => collect(["/x/a.app.tar.gz"], { partial: true })).toThrow(/no \.sig/);
  });

  it("a CI release needs every platform; a local simulator may leave some out", () => {
    const noAndroid = without("apk/app-universal-release.apk");
    expect(() => release({ builtDir: built(noAndroid), outDir: tmp(), version: "0.3.1" })).toThrow(/android/);
    const out = tmp();
    release({ builtDir: built(noAndroid), outDir: out, version: "0.3.1", base: "https://127.0.0.1:8443/v0.3.1/", partial: true });
    const latest = JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8"));
    expect(latest.platforms["darwin-aarch64"].url).toBe("https://127.0.0.1:8443/v0.3.1/inkledger_0.3.1_universal.app.tar.gz");
  });

  it("refuses a version that isn't a release's", () => {
    expect(() => release({ builtDir: built(ALL), outDir: tmp(), version: "../0.3.1" })).toThrow(/Not a release version/);
  });
});

describe("the release check", () => {
  /** A copy of the files the check reads, changed by `edit`. */
  function repo(edit: { pkg?: object; cargo?: string; pubkey?: string } = {}): string {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "src-tauri"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "0.3.1", inkledger: { minClient: { desktop: "0.3.0", android: "0.3.1" } }, ...edit.pkg }));
    fs.writeFileSync(path.join(dir, "src-tauri/Cargo.toml"), `[package]\nname = "inkledger"\nversion = "${edit.cargo ?? "0.3.1"}"\n`);
    fs.writeFileSync(path.join(dir, "src-tauri/tauri.conf.json"), JSON.stringify({ plugins: { updater: { pubkey: edit.pubkey ?? "dW50cnVzdGVkIGNvbW1lbnQ6", requireSignedVersion: true } } }));
    return dir;
  }

  it("passes when everything agrees", () => expect(releaseProblems(repo(), "v0.3.1")).toEqual([]));
  it("the tag, Cargo.toml and package.json must agree", () => {
    expect(releaseProblems(repo(), "v0.3.2").join()).toMatch(/Tag v0.3.2/);
    expect(releaseProblems(repo({ cargo: "0.3.0" }), "v0.3.1").join()).toMatch(/Cargo.toml/);
  });
  it("inkledger.minClient must be versions at most the release's", () => {
    expect(releaseProblems(repo({ pkg: { inkledger: { minClient: { desktop: "0.4.0", android: "0.3.1" } } } }), "v0.3.1").join()).toMatch(/above/);
    expect(releaseProblems(repo({ pkg: { inkledger: { minClient: { desktop: "latest", android: "0.3.1" } } } }), "v0.3.1").join()).toMatch(/x\.y\.z/);
  });
  it("the updater's placeholder key never reaches a release", () => {
    expect(releaseProblems(repo({ pubkey: PUBKEY_PLACEHOLDER }), "v0.3.1").join()).toMatch(/placeholder/);
  });
  it("this repository's own files agree with its package.json (apart from the key, made before the tag)", () => {
    const root = path.join(import.meta.dirname, "..");
    const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
    expect(releaseProblems(root, `v${version}`).filter(p => !p.includes("pubkey"))).toEqual([]);
  });
});
