// Which app versions a server works with (GET /api/version), shared by the server, the page's
// update gate and the release scripts (scripts/updater-manifest.mjs imports this file as it is:
// plain TypeScript Node can strip, no imports).

/** The public repository whose GitHub Releases carry the apps (desktop updater, bootstrap links, APK). */
export const RELEASE_REPO = "inkledger/inkledger";

/** On a 503 of a canary switched off from the Cluster page (api/cluster/canary.ts): an open page reloads into its notice. */
export const CANARY_OFF_HEADER = "x-ikl-canary-off";

/** The lowest app version this server still works with, per native shell. */
export type MinClient = { desktop: string; android: string };

/** What GET /api/version answers (public, no session). */
export type VersionInfo = {
  /** This server's version (package.json). */
  version: string;
  /** The page build it serves (contracts/appBuild.ts); null in development. */
  build: string | null;
  /** A tagged release: its GitHub Release exists. A canary or a local build has none to update to. */
  released: boolean;
  minClient: MinClient;
  /** The release's page, when released. */
  releaseUrl: string | null;
  /**
   * The files its release has so far (api/lib/releaseFiles.ts): each platform's come when its build
   * is done. Null or missing when the server can't tell: every file is then taken to be there.
   */
  files?: string[] | null;
};

/** A native shell, as the page reads it from native_info. */
export type ClientShell = { platform: keyof MinClient; version: string };

/**
 * How a native shell stands with its server:
 *   ok      — the same version
 *   newer   — the shell is ahead of the server (said, never downgraded)
 *   behind  — an update exists and is offered; the shell still works
 *   blocked — under the server's minimum: only the update is offered
 */
export type ClientVerdict = "ok" | "newer" | "behind" | "blocked";

const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

/** "x.y.z" as numbers; null for anything else (a pre-release, junk). */
export function parseVersion(v: string): [number, number, number] | null {
  const m = SEMVER.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative, zero or positive as a is before, equal to or after b; null when either can't be read. */
export function compareVersions(a: string, b: string): number | null {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * The shell against its server. Anything unreadable is "ok": a version the page can't read
 * never locks anyone out. A server without a release (a canary, a local build) never blocks:
 * there would be nothing to update to.
 */
export function clientVerdict(client: ClientShell, info: VersionInfo): ClientVerdict {
  const toServer = compareVersions(client.version, info.version);
  if (toServer === null) return "ok";
  const toMin = compareVersions(client.version, info.minClient[client.platform]);
  if (toMin !== null && toMin < 0 && info.released) return "blocked";
  if (toServer > 0) return "newer";
  return toServer < 0 ? "behind" : "ok";
}

/** The release's tag for a version. */
export const releaseTag = (version: string): string => `v${version}`;

/** The release's page on GitHub. */
export const releasePageUrl = (version: string): string => `https://github.com/${RELEASE_REPO}/releases/tag/${releaseTag(version)}`;

/** Where a release's files are downloaded from: the desktop updater accepts no other prefix. */
export const releaseDownloadBase = (version: string): string => `https://github.com/${RELEASE_REPO}/releases/download/${releaseTag(version)}/`;

/** A Mac's architecture as the app names its own (Rust's std::env::consts::ARCH, the updater's darwin-<arch>). */
export type MacArch = "aarch64" | "x86_64";

const isMacArch = (v: unknown): v is MacArch => v === "aarch64" || v === "x86_64";

/**
 * The files of a release, by the names CI uploads them under (scripts/updater-manifest.mjs).
 * The gate's links to them (an app too old for the updater, Android) depend on these names.
 * Each Mac has its own build, named for people ("apple-silicon", "intel"), not by its target triple.
 */
export function releaseAssets(version: string) {
  return {
    /** macOS on Apple silicon (M1 and later). */
    macArmDmg: `inkledger_${version}_apple-silicon.dmg`,
    /** macOS on Intel. */
    macIntelDmg: `inkledger_${version}_intel.dmg`,
    /** What the updater of an Apple silicon Mac downloads (darwin-aarch64, and its .sig). */
    macArmUpdate: `inkledger_${version}_apple-silicon.app.tar.gz`,
    /** What the updater of an Intel Mac downloads (darwin-x86_64, and its .sig). */
    macIntelUpdate: `inkledger_${version}_intel.app.tar.gz`,
    /** Windows installer, also what its updater downloads (and its .sig). */
    windowsSetup: `inkledger_${version}_x64-setup.exe`,
    android: `inkledger_${version}_arm64.apk`,
    manifest: "latest.json",
    sums: "SHA256SUMS",
  };
}

/** An installer of a release; `mac` names the Mac it is for (null off macOS). */
export type Download = { url: string; mac: MacArch | null };

/**
 * The installers a shell downloads by hand (too old for the updater, or the updater can't check):
 * none where there is none. A Mac that says its architecture gets its own build; one that doesn't
 * (apps up to 0.3.4, or an answer this can't read) gets both, Apple silicon first, for the person to pick.
 */
export function bootstrapDownloads(platform: string, version: string, arch?: string | null): Download[] {
  const assets = releaseAssets(version);
  const base = releaseDownloadBase(version);
  if (platform === "macos") {
    const mac: Download[] = [
      { url: base + assets.macArmDmg, mac: "aarch64" },
      { url: base + assets.macIntelDmg, mac: "x86_64" },
    ];
    return isMacArch(arch) ? mac.filter(d => d.mac === arch) : mac;
  }
  const file = platform === "windows" ? assets.windowsSetup : platform === "android" ? assets.android : null;
  return file ? [{ url: base + file, mac: null }] : [];
}

/**
 * Whether the release already has what this shell would download: nothing is offered (nor demanded)
 * before. A Mac that doesn't say its architecture waits for both builds. A platform with no release
 * file at all (Linux) has nothing to wait for.
 */
export function releaseReadyFor(platform: string, info: Pick<VersionInfo, "version" | "files">, arch?: string | null): boolean {
  const { files } = info;
  if (!files) return true;
  const a = releaseAssets(info.version);
  const macs = { aarch64: [a.macArmDmg, a.macArmUpdate], x86_64: [a.macIntelDmg, a.macIntelUpdate] };
  const needed =
    platform === "macos" ? (isMacArch(arch) ? macs[arch] : [...macs.aarch64, ...macs.x86_64]) : platform === "windows" ? [a.windowsSetup] : platform === "android" ? [a.android] : [];
  return needed.every(f => files.includes(f));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** A /api/version answer the page can trust the shape of; anything else means "don't gate". */
export function isVersionInfo(v: unknown): v is VersionInfo {
  if (!isRecord(v) || !isRecord(v.minClient)) return false;
  return (
    typeof v.version === "string" &&
    (v.build === null || typeof v.build === "string") &&
    typeof v.released === "boolean" &&
    typeof v.minClient.desktop === "string" &&
    typeof v.minClient.android === "string" &&
    (v.releaseUrl === null || typeof v.releaseUrl === "string") &&
    (v.files === undefined || v.files === null || (Array.isArray(v.files) && v.files.every(f => typeof f === "string")))
  );
}
