import fs from "node:fs";
import path from "node:path";
import { compareVersions, parseVersion, releasePageUrl, type MinClient, type VersionInfo } from "@contracts/version";
import { serverBuild } from "./appBuild";

type Package = { version?: unknown; inkledger?: { minClient?: Partial<Record<keyof MinClient, unknown>> } };

let cached: Package | undefined;

/**
 * inkledger's package.json, found by walking up from this module: api/lib/ in development and
 * tests, dist/ in the built server (/app/dist beside /app/package.json in the image).
 */
export function findPackage(from: string): Package {
  let dir = from;
  for (let i = 0; i < 5; i++) {
    const file = path.join(dir, "package.json");
    try {
      const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as Package & { name?: unknown };
      if (pkg.name === "inkledger") return pkg;
    } catch {
      // none here: one level up
    }
    dir = path.dirname(dir);
  }
  return {};
}

const pkg = (): Package => (cached ??= findPackage(import.meta.dirname));

/** This server's version; "0.0.0" when no package.json is found (never a crash over it). */
export function serverVersion(): string {
  const v = pkg().version;
  return typeof v === "string" && parseVersion(v) ? v : "0.0.0";
}

/**
 * The lowest app version this server works with (package.json → inkledger.minClient). A value
 * missing, unreadable or above the server's own version falls back to x.y.0 of the server: a
 * shell of the same minor version always works.
 */
export function minClientOf(p: Package, version: string): MinClient {
  const [major, minor] = parseVersion(version) ?? [0, 0];
  const fallback = `${major}.${minor}.0`;
  const pick = (raw: unknown): string => {
    if (typeof raw !== "string" || !parseVersion(raw)) return fallback;
    const cmp = compareVersions(raw, version);
    return cmp !== null && cmp <= 0 ? raw : fallback;
  };
  return { desktop: pick(p.inkledger?.minClient?.desktop), android: pick(p.inkledger?.minClient?.android) };
}

/** A tagged release (INKLEDGER_RELEASED=1, set by CI when it builds a tag's image): its GitHub Release exists. */
export const serverReleased = (): boolean => process.env.INKLEDGER_RELEASED === "1";

/** What GET /api/version answers. */
export function versionInfo(): VersionInfo {
  const version = serverVersion();
  const released = serverReleased();
  return {
    version,
    build: serverBuild(),
    released,
    minClient: minClientOf(pkg(), version),
    releaseUrl: released ? releasePageUrl(version) : null,
  };
}
