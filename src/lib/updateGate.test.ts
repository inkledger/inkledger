import { describe, expect, it } from "vitest";
import { isVersionInfo, releaseAssets, type VersionInfo } from "@contracts/version";
import { dismissKey, gateOf, gatesOf, shellOf, shownGate, wayOf } from "./updateGate";

const info = (o: Partial<VersionInfo> = {}): VersionInfo => ({
  version: "0.3.2",
  build: "b2",
  released: true,
  minClient: { desktop: "0.3.1", android: "0.3.1" },
  releaseUrl: "https://github.com/inkledger/inkledger/releases/tag/v0.3.2",
  ...o,
});
const mac = (version: string) => ({ platform: "macos" as const, version });

describe("the update gate", () => {
  it("never gates without a readable /api/version (down, a 503, an old server)", () => {
    expect(gateOf(null, mac("0.1.0"), "b1")).toEqual({ kind: "none" });
  });

  it("blocks a shell under the minimum, only on a released server", () => {
    expect(gateOf(info(), mac("0.3.0"), "b2")).toMatchObject({ kind: "blocked", client: "0.3.0", platform: "desktop" });
    // A canary or a local build: nothing to update to, so nothing is said.
    expect(gateOf(info({ released: false }), mac("0.3.0"), "b2")).toEqual({ kind: "none" });
    expect(gateOf(info({ released: false }), mac("0.4.0"), "b2")).toMatchObject({ kind: "newer" });
  });

  it("a shell too old for the updater gets its installer's link; a newer one the updater", () => {
    const base = "https://github.com/inkledger/inkledger/releases/download/v0.3.2/";
    const arm = { url: base + "inkledger_0.3.2_apple-silicon.dmg", mac: "aarch64" };
    const intel = { url: base + "inkledger_0.3.2_intel.dmg", mac: "x86_64" };
    // A Mac app that doesn't say its architecture (all up to 0.3.4): both installers, each named.
    expect(wayOf(mac("0.3.0"), info())).toEqual({ kind: "link", downloads: [arm, intel], android: false });
    // The installer stays at hand for when the app can't check (a sign-in proxy).
    expect(wayOf({ platform: "windows", version: "0.3.1" }, info())).toEqual({
      kind: "updater",
      fallback: [{ url: base + "inkledger_0.3.2_x64-setup.exe", mac: null }],
    });
    // A Mac app that says its architecture: only its own build.
    expect(wayOf({ ...mac("0.3.1"), arch: "x86_64" }, info())).toEqual({ kind: "updater", fallback: [intel] });
    expect(wayOf({ ...mac("0.3.1"), arch: "aarch64" }, info())).toEqual({ kind: "updater", fallback: [arm] });
    expect(wayOf(mac("0.3.1"), info())).toEqual({ kind: "updater", fallback: [arm, intel] });
    expect(wayOf({ platform: "android", version: "0.3.1" }, info())).toMatchObject({ kind: "link", android: true });
    expect(wayOf({ platform: "linux", version: "0.3.1" }, info())).toEqual({ kind: "none" });
    expect(wayOf(mac("0.3.1"), info({ released: false }))).toEqual({ kind: "none" });
  });

  it("the web has no version: only another build than the server serves offers a reload", () => {
    expect(gateOf(info(), null, "b2")).toEqual({ kind: "none" });
    expect(gateOf(info(), null, "b1")).toMatchObject({ kind: "reload" });
    // Development: no build on either side.
    expect(gateOf(info({ build: null }), null, null)).toEqual({ kind: "none" });
  });

  it("a blocked shell sees the block before any reload; an update offered comes before a reload", () => {
    expect(gatesOf(info(), mac("0.2.0"), "b1")).toEqual([expect.objectContaining({ kind: "blocked" })]);
    expect(gatesOf(info(), mac("0.3.1"), "b1").map(g => g.kind)).toEqual(["behind", "reload"]);
  });

  it("a platform with no release file is never locked out: told instead", () => {
    expect(gateOf(info(), { platform: "linux", version: "0.2.0" }, "b2")).toMatchObject({ kind: "behind", way: { kind: "none" } });
  });

  it("a shell is told nothing, and never blocked, before the release has its own file", () => {
    const a = releaseAssets("0.3.2");
    const windows = { platform: "windows" as const, version: "0.2.0" };
    const armOnly = info({ files: [a.macArmDmg, a.macArmUpdate] });
    expect(gateOf(armOnly, windows, "b2")).toEqual({ kind: "none" });
    expect(gateOf(armOnly, { platform: "android", version: "0.3.1" }, "b2")).toEqual({ kind: "none" });
    expect(gateOf(armOnly, { ...mac("0.3.1"), arch: "aarch64" }, "b2")).toMatchObject({ kind: "behind" });
    expect(gateOf(armOnly, { ...mac("0.3.1"), arch: "x86_64" }, "b2")).toEqual({ kind: "none" });
    // It doesn't say which Mac it is: both builds must be there.
    expect(gateOf(armOnly, mac("0.3.0"), "b2")).toEqual({ kind: "none" });
    expect(gateOf(info({ files: [a.windowsSetup] }), windows, "b2")).toMatchObject({ kind: "blocked" });
    // A page to reload is still offered; a server that can't tell goes on as if all were there.
    expect(gateOf(armOnly, windows, "b1")).toMatchObject({ kind: "reload" });
    expect(gateOf(info({ files: null }), windows, "b2")).toMatchObject({ kind: "blocked" });
    expect([isVersionInfo(info({ files: [] })), isVersionInfo(info({ files: null })), isVersionInfo({ ...info(), files: [1] })]).toEqual([true, true, false]);
  });

  it("behind and newer shells are told; iOS has no gate", () => {
    expect(gateOf(info(), mac("0.3.1"), "b2")).toMatchObject({ kind: "behind", way: { kind: "updater" } });
    expect(gateOf(info(), mac("0.4.0"), "b2")).toMatchObject({ kind: "newer" });
    expect(shellOf({ platform: "ios", version: "0.1.0" })).toBeNull();
  });

  it("a dismissal holds for one version (or build) of its own kind of bar, never for a block", () => {
    const behind = gateOf(info(), mac("0.3.1"), "b2");
    expect(dismissKey(behind)).toEqual({ bar: "behind", key: "0.3.2" });
    expect(dismissKey(gateOf(info(), mac("0.3.0"), "b2"))).toBeNull();
    expect(dismissKey(gateOf(info(), null, "b1"))).toEqual({ bar: "reload", key: "b2" });
    const none = { behind: null, newer: null, reload: null };
    const both = gatesOf(info(), mac("0.3.1"), "b1");
    // The update dismissed: the reload bar still shows; both dismissed: nothing.
    expect(shownGate(both, { ...none, behind: "0.3.2" })).toMatchObject({ kind: "reload" });
    expect(shownGate(both, { ...none, behind: "0.3.2", reload: "b2" })).toEqual({ kind: "none" });
    // The next version comes back.
    expect(shownGate(gatesOf(info({ version: "0.3.3" }), mac("0.3.1"), "b2"), { ...none, behind: "0.3.2" })).toMatchObject({ kind: "behind" });
    // A block can't be dismissed.
    expect(shownGate(gatesOf(info(), mac("0.2.0"), "b2"), { behind: "0.3.2", newer: "0.3.2", reload: "b2" })).toMatchObject({ kind: "blocked" });
  });
});
