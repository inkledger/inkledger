#!/usr/bin/env node
// The files of a GitHub Release, from what the CI jobs built (.github/workflows/ci.yml, "release"):
// renamed to the names the apps link (contracts/version.ts releaseAssets), the desktop updater's
// latest.json (each platform's signature and URL), and SHA256SUMS over everything.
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

/** Every file under `dir`, depth first. */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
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
  const found = {
    macDmg: one(files, ".dmg"),
    macUpdate: one(files, ".app.tar.gz"),
    windowsSetup: one(files, "-setup.exe"),
    android: one(files, ".apk"),
  };
  for (const role of ["macUpdate", "windowsSetup"]) {
    const file = found[role];
    if (file && !files.includes(`${file}.sig`)) throw new Error(`${basename(file)} has no .sig: the updater would refuse it, and it is never announced unsigned`);
  }
  if (!partial) {
    const missing = Object.entries(found).filter(([, f]) => !f).map(([role]) => role);
    if (missing.length) throw new Error(`Missing from the release: ${missing.join(", ")}`);
  }
  return found;
}

/** latest.json (the updater's "static" format): one universal macOS archive serves both Mac architectures. */
export function manifest({ version, base, notes, pubDate, macSig, windowsSig }) {
  const names = releaseAssets(version);
  const platforms = {};
  if (macSig) {
    const mac = { signature: macSig.trim(), url: base + names.macUpdate };
    platforms["darwin-aarch64"] = mac;
    platforms["darwin-x86_64"] = mac;
  }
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
  for (const role of ["macDmg", "macUpdate", "windowsSetup", "android"]) {
    if (!found[role]) continue;
    put(found[role], names[role]);
    if (role === "macUpdate" || role === "windowsSetup") put(`${found[role]}.sig`, `${names[role]}.sig`);
  }
  const latest = manifest({
    version,
    base: base ?? releaseDownloadBase(version),
    notes,
    pubDate,
    macSig: found.macUpdate ? readFileSync(`${found.macUpdate}.sig`, "utf8") : null,
    windowsSig: found.windowsSetup ? readFileSync(`${found.windowsSetup}.sig`, "utf8") : null,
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
