#!/usr/bin/env node
// The files of a GitHub Release, from what the CI jobs built (.github/workflows/ci.yml, "release"):
// renamed to the names the apps link (contracts/version.ts releaseAssets), the desktop updater's
// latest.json (each platform's signature and URL: each Mac architecture its own build), and
// SHA256SUMS over everything.
//
//   node scripts/updater-manifest.mjs <built-dir> <out-dir>
//     [--version x.y.z]     default: package.json's
//     [--base-url <url>]    where the files are downloaded from (default: the GitHub Release of the version;
//                           a local release simulator passes its own, docs/native.md "Testing the updater")
//     [--partial]           platforms not built are left out (the simulator); a CI release needs them all
//
// An updater archive without its .sig fails, always: an unsigned update is never announced.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseVersion, releaseAssets, releaseDownloadBase } from "../contracts/version.ts";

const ROOT = new URL("..", import.meta.url).pathname;

/** The roles the updater downloads: each needs its .sig. */
const UPDATERS = ["macArmUpdate", "macIntelUpdate", "windowsSetup"];

/** Every file under `dir`, depth first. */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

/**
 * The Mac builds, by the architecture the updater names them with (darwin-<arch>): the CI artifact
 * of each (app-<matrix name>, .github/workflows/ci.yml "desktop") and the cargo target directory of a
 * local `--target` build. scripts/check-release.mjs checks the workflow builds both.
 */
export const MAC_BUILDS = {
  aarch64: { artifact: "app-macos-arm", target: "aarch64-apple-darwin" },
  x86_64: { artifact: "app-macos-intel", target: "x86_64-apple-darwin" },
};

/** Which Mac a built file is for, from the directories in its path; null when none or both say. */
export function macArchOf(file) {
  const parts = file.split(/[\\/]/);
  const archs = Object.entries(MAC_BUILDS)
    .filter(([, b]) => parts.includes(b.artifact) || parts.includes(b.target))
    .map(([arch]) => arch);
  return archs.length === 1 ? archs[0] : null;
}

/** The one built file whose name ends with `suffix`; null when none, an error when several. */
function one(files, suffix) {
  const found = files.filter(f => basename(f).endsWith(suffix));
  if (found.length > 1) throw new Error(`Several files end with ${suffix}: ${found.map(f => basename(f)).join(", ")}`);
  return found[0] ?? null;
}

/**
 * What the built directory holds, by role. An updater archive needs its .sig beside it; with
 * `partial` false every platform must be there.
 */
export function collect(files, { partial = false } = {}) {
  // A Mac file is never guessed to be for one Mac or the other: the wrong build would be served.
  for (const f of files.filter(f => f.endsWith(".dmg") || f.endsWith(".app.tar.gz"))) {
    if (!macArchOf(f)) throw new Error(`${basename(f)}: can't tell which Mac it is for (${f}): it must be under ${Object.values(MAC_BUILDS).flatMap(b => [b.artifact, b.target]).join(", ")}`);
  }
  const forMac = arch => files.filter(f => macArchOf(f) === arch);
  const found = {
    macArmDmg: one(forMac("aarch64"), ".dmg"),
    macArmUpdate: one(forMac("aarch64"), ".app.tar.gz"),
    macIntelDmg: one(forMac("x86_64"), ".dmg"),
    macIntelUpdate: one(forMac("x86_64"), ".app.tar.gz"),
    windowsSetup: one(files, "-setup.exe"),
    android: one(files, ".apk"),
  };
  for (const role of UPDATERS) {
    const file = found[role];
    if (file && !files.includes(`${file}.sig`)) throw new Error(`${basename(file)} has no .sig: the updater would refuse it, and it is never announced unsigned`);
  }
  if (!partial) {
    const missing = Object.entries(found).filter(([, f]) => !f).map(([role]) => role);
    if (missing.length) throw new Error(`Missing from the release: ${missing.join(", ")}`);
  }
  return found;
}

/**
 * latest.json (the updater's "static" format): each Mac its own build. The updater asks for
 * darwin-<the running app's architecture>, so a universal app installed before (0.3.4 and earlier)
 * moves to the build of the Mac it runs on.
 */
export function manifest({ version, base, notes, pubDate, macArmSig, macIntelSig, windowsSig }) {
  const names = releaseAssets(version);
  const platforms = {};
  if (macArmSig) platforms["darwin-aarch64"] = { signature: macArmSig.trim(), url: base + names.macArmUpdate };
  if (macIntelSig) platforms["darwin-x86_64"] = { signature: macIntelSig.trim(), url: base + names.macIntelUpdate };
  if (windowsSig) platforms["windows-x86_64"] = { signature: windowsSig.trim(), url: base + names.windowsSetup };
  return { version, notes, pub_date: pubDate, platforms };
}

/** SHA256SUMS: "<hex>  <name>" per file, sorted by name (shasum -c reads it). */
export function sums(files) {
  return (
    [...files]
      .sort((a, b) => basename(a).localeCompare(basename(b)))
      .map(f => `${createHash("sha256").update(readFileSync(f)).digest("hex")}  ${basename(f)}`)
      .join("\n") + "\n"
  );
}

/** Builds the release directory; returns the files written. */
export function release({ builtDir, outDir, version, base, partial = false, notes = `inkledger ${version}`, pubDate = new Date().toISOString() }) {
  if (!parseVersion(version)) throw new Error(`Not a release version: ${version}`);
  const found = collect(walk(builtDir), { partial });
  const names = releaseAssets(version);
  mkdirSync(outDir, { recursive: true });
  const written = [];
  const put = (from, name) => {
    const to = join(outDir, name);
    copyFileSync(from, to);
    written.push(to);
  };
  for (const role of ["macArmDmg", "macArmUpdate", "macIntelDmg", "macIntelUpdate", "windowsSetup", "android"]) {
    if (!found[role]) continue;
    put(found[role], names[role]);
    if (UPDATERS.includes(role)) put(`${found[role]}.sig`, `${names[role]}.sig`);
  }
  const sig = role => (found[role] ? readFileSync(`${found[role]}.sig`, "utf8") : null);
  const latest = manifest({
    version,
    base: base ?? releaseDownloadBase(version),
    notes,
    pubDate,
    macArmSig: sig("macArmUpdate"),
    macIntelSig: sig("macIntelUpdate"),
    windowsSig: sig("windowsSetup"),
  });
  const latestPath = join(outDir, names.manifest);
  writeFileSync(latestPath, JSON.stringify(latest, null, 2) + "\n");
  written.push(latestPath);
  const sumsPath = join(outDir, names.sums);
  writeFileSync(sumsPath, sums(written));
  return [...written, sumsPath];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = name => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args.splice(i, 2)[1];
  };
  const partial = args.includes("--partial");
  const version = flag("--version") ?? JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const base = flag("--base-url");
  const [builtDir, outDir] = args.filter(a => a !== "--partial");
  if (!builtDir || !outDir || !statSync(builtDir).isDirectory()) {
    console.error("usage: node scripts/updater-manifest.mjs <built-dir> <out-dir> [--version x.y.z] [--base-url url] [--partial]");
    process.exit(2);
  }
  const files = release({ builtDir, outDir, version, base: base && (base.endsWith("/") ? base : `${base}/`), partial });
  for (const f of files) console.log(`  ${basename(f)}`);
}
