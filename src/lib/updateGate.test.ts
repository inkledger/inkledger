import { describe, expect, it } from "vitest";
import type { VersionInfo } from "@contracts/version";
import { dismissKey, gateOf, shellOf, wayOf } from "./updateGate";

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
    expect(wayOf(mac("0.3.0"), info())).toEqual({ kind: "link", url: "https://github.com/inkledger/inkledger/releases/download/v0.3.2/inkledger_0.3.2_universal.dmg", android: false });
    expect(wayOf({ platform: "windows", version: "0.3.1" }, info())).toEqual({ kind: "updater" });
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

  it("a blocked shell sees the block before any reload", () => {
    expect(gateOf(info(), mac("0.2.0"), "b1")).toMatchObject({ kind: "blocked" });
  });

  it("behind and newer shells are told; iOS has no gate", () => {
    expect(gateOf(info(), mac("0.3.1"), "b2")).toMatchObject({ kind: "behind", way: { kind: "updater" } });
    expect(gateOf(info(), mac("0.4.0"), "b2")).toMatchObject({ kind: "newer" });
    expect(shellOf({ platform: "ios", version: "0.1.0" })).toBeNull();
  });

  it("a dismissal holds for one version (or build), never for a block", () => {
    const behind = gateOf(info(), mac("0.3.1"), "b2");
    expect(dismissKey(behind)).toBe("behind:0.3.2");
    expect(dismissKey(gateOf(info({ version: "0.3.3" }), mac("0.3.1"), "b2"))).toBe("behind:0.3.3");
    expect(dismissKey(gateOf(info(), mac("0.3.0"), "b2"))).toBeNull();
    expect(dismissKey(gateOf(info(), null, "b1"))).toBe("reload:b2");
  });
});
