import { describe, expect, it } from "vitest";
import { bootstrapUrl, clientVerdict, compareVersions, isVersionInfo, parseVersion, releaseAssets, releaseDownloadBase, type VersionInfo } from "./version";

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
    expect(bootstrapUrl("macos", "0.3.1")).toBe(releaseDownloadBase("0.3.1") + a.macDmg);
    expect(bootstrapUrl("windows", "0.3.1")).toBe(releaseDownloadBase("0.3.1") + a.windowsSetup);
    expect(bootstrapUrl("android", "0.3.1")).toBe(releaseDownloadBase("0.3.1") + a.android);
    expect(bootstrapUrl("linux", "0.3.1")).toBeNull();
    expect(releaseDownloadBase("0.3.1")).toBe("https://github.com/inkledger/inkledger/releases/download/v0.3.1/");
  });

  it("only a well-formed answer is trusted", () => {
    expect(isVersionInfo(info())).toBe(true);
    expect(isVersionInfo({ ...info(), released: "yes" })).toBe(false);
    expect(isVersionInfo({ ...info(), minClient: null })).toBe(false);
    expect(isVersionInfo("<html>")).toBe(false);
    expect(isVersionInfo(null)).toBe(false);
  });
});
