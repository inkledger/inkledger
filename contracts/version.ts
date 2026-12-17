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

/**
 * The files of a release, by the names CI uploads them under (scripts/updater-manifest.mjs).
 * The gate's links to them (an app too old for the updater, Android) depend on these names.
 */
export function releaseAssets(version: string) {
  return {
    /** macOS, Apple silicon and Intel in one app. */
    macDmg: `inkledger_${version}_universal.dmg`,
    /** What the macOS updater downloads (and its .sig). */
    macUpdate: `inkledger_${version}_universal.app.tar.gz`,
    /** Windows installer, also what its updater downloads (and its .sig). */
    windowsSetup: `inkledger_${version}_x64-setup.exe`,
    android: `inkledger_${version}_arm64.apk`,
    manifest: "latest.json",
    sums: "SHA256SUMS",
  };
}

/** The installer a shell too old for the updater downloads by hand; null where there is none. */
export function bootstrapUrl(platform: string, version: string): string | null {
  const assets = releaseAssets(version);
  const file = platform === "macos" ? assets.macDmg : platform === "windows" ? assets.windowsSetup : platform === "android" ? assets.android : null;
  return file ? releaseDownloadBase(version) + file : null;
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
    (v.releaseUrl === null || typeof v.releaseUrl === "string")
  );
}
