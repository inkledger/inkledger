import { describe, expect, it } from "vitest";
import { bootstrapDownloads, clientVerdict, compareVersions, isVersionInfo, parseVersion, releaseAssets, releaseDownloadBase, type VersionInfo } from "./version";

const info = (o: Partial<VersionInfo> = {}): VersionInfo => ({
  version: "0.3.1",
  build: "b1",
  released: true,
  minClient: { desktop: "0.3.0", android: "0.3.0" },
  releaseUrl: null,
  ...o,
});
const desktop = (version: string) => ({ platform: "desktop" as const, version });

describe("versions", () => {
  it("reads only plain x.y.z", () => {
    expect(parseVersion("0.3.1")).toEqual([0, 3, 1]);
    expect(parseVersion(" 10.0.12 ")).toEqual([10, 0, 12]);
    for (const junk of ["", "0.3", "0.3.1-rc.1", "0.3.1+abc", "v0.3.1", "a.b.c", "0.3.1.4", "../0.3.1"]) expect(parseVersion(junk), junk).toBeNull();
  });

  it("compares numerically, not as text", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.3.1", "0.3.1")).toBe(0);
    expect(compareVersions("0.3.0", "0.3.1")).toBeLessThan(0);
    expect(compareVersions("0.3.0", "junk")).toBeNull();
  });
});

describe("clientVerdict", () => {
  it("equal is ok", () => expect(clientVerdict(desktop("0.3.1"), info())).toBe("ok"));
  it("a patch behind, above the minimum: behind (offered, not forced)", () => expect(clientVerdict(desktop("0.3.0"), info())).toBe("behind"));
  it("a minor behind, under the minimum: blocked", () => expect(clientVerdict(desktop("0.2.9"), info())).toBe("blocked"));
  it("exactly the minimum is not blocked", () => expect(clientVerdict(desktop("0.3.0"), info({ minClient: { desktop: "0.3.0", android: "0.3.1" } }))).toBe("behind"));
  it("each platform has its own minimum", () => {
    const i = info({ minClient: { desktop: "0.3.0", android: "0.3.1" } });
    expect(clientVerdict({ platform: "android", version: "0.3.0" }, i)).toBe("blocked");
    expect(clientVerdict(desktop("0.3.0"), i)).toBe("behind");
  });
  it("a shell newer than the server is only told", () => expect(clientVerdict(desktop("0.4.0"), info())).toBe("newer"));
  it("a server without a release (canary, local build) never blocks", () => expect(clientVerdict(desktop("0.2.0"), info({ released: false }))).toBe("behind"));
  it("pre-releases and junk never block", () => {
    expect(clientVerdict(desktop("0.2.0-rc.1"), info())).toBe("ok");
    expect(clientVerdict(desktop("garbage"), info())).toBe("ok");
    expect(clientVerdict(desktop("0.2.0"), info({ version: "junk" }))).toBe("ok");
    // An unreadable minimum: compared with the server alone.
    expect(clientVerdict(desktop("0.2.0"), info({ minClient: { desktop: "x", android: "x" } }))).toBe("behind");
  });
});

describe("release files", () => {
  it("bootstrap links point at the release's own files", () => {
    const a = releaseAssets("0.3.1");
    const base = releaseDownloadBase("0.3.1");
    expect(bootstrapDownloads("windows", "0.3.1")).toEqual([{ url: base + a.windowsSetup, mac: null }]);
    expect(bootstrapDownloads("android", "0.3.1")).toEqual([{ url: base + a.android, mac: null }]);
    expect(bootstrapDownloads("linux", "0.3.1")).toEqual([]);
    expect(releaseDownloadBase("0.3.1")).toBe("https://github.com/inkledger/inkledger/releases/download/v0.3.1/");
  });

  it("a Mac gets the build of its own architecture, both when it doesn't say", () => {
    const a = releaseAssets("0.3.5");
    const base = releaseDownloadBase("0.3.5");
    // The names say which Mac they are for on the release page too.
    expect([a.macArmDmg, a.macIntelDmg, a.macArmUpdate, a.macIntelUpdate]).toEqual([
      "inkledger_0.3.5_apple-silicon.dmg",
      "inkledger_0.3.5_intel.dmg",
      "inkledger_0.3.5_apple-silicon.app.tar.gz",
      "inkledger_0.3.5_intel.app.tar.gz",
    ]);
    const arm = { url: base + a.macArmDmg, mac: "aarch64" };
    const intel = { url: base + a.macIntelDmg, mac: "x86_64" };
    expect(bootstrapDownloads("macos", "0.3.5", "aarch64")).toEqual([arm]);
    expect(bootstrapDownloads("macos", "0.3.5", "x86_64")).toEqual([intel]);
    // An app from before it said its architecture (or one this page can't read): both, Apple silicon first.
    for (const unknown of [undefined, null, "", "arm", "powerpc"]) expect(bootstrapDownloads("macos", "0.3.5", unknown), String(unknown)).toEqual([arm, intel]);
  });

  it("only a well-formed answer is trusted", () => {
    expect(isVersionInfo(info())).toBe(true);
    expect(isVersionInfo({ ...info(), released: "yes" })).toBe(false);
    expect(isVersionInfo({ ...info(), minClient: null })).toBe(false);
    expect(isVersionInfo("<html>")).toBe(false);
    expect(isVersionInfo(null)).toBe(false);
  });
});
