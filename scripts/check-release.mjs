#!/usr/bin/env node
// Before a tag's release (.github/workflows/ci.yml, "Check release version"): the tag, package.json,
// src-tauri/Cargo.toml and inkledger.minClient agree, and the desktop updater has its real public key.
//
//   node scripts/check-release.mjs v0.3.1
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareVersions, parseVersion } from "../contracts/version.ts";

/** The placeholder tauri.conf.json carries until the updater key is made (docs/native.md "Release keys"). */
export const PUBKEY_PLACEHOLDER = "REPLACE_BEFORE_TAG_WITH_THE_UPDATER_PUBLIC_KEY";

/** What is wrong for releasing `tag` from the files under `root`; empty when nothing. */
export function releaseProblems(root, tag) {
  const read = p => readFileSync(join(root, p), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const problems = [];
  const version = pkg.version;
  if (!parseVersion(version)) problems.push(`package.json version "${version}" is not x.y.z`);
  if (tag !== `v${version}`) problems.push(`Tag ${tag} does not match package.json v${version}`);
  const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
  if (cargo !== version) problems.push(`src-tauri/Cargo.toml version ${cargo} does not match package.json ${version}`);
  const min = pkg.inkledger?.minClient;
  if (min !== undefined) {
    for (const platform of ["desktop", "android"]) {
      const v = min?.[platform];
      const cmp = typeof v === "string" ? compareVersions(v, version) : null;
      if (cmp === null) problems.push(`inkledger.minClient.${platform} must be x.y.z, not ${JSON.stringify(v)}`);
      else if (cmp > 0) problems.push(`inkledger.minClient.${platform} ${v} is above the version ${version}`);
    }
    const extra = Object.keys(min ?? {}).filter(k => k !== "desktop" && k !== "android");
    if (extra.length) problems.push(`inkledger.minClient has unknown keys: ${extra.join(", ")}`);
  }
  const updater = JSON.parse(read("src-tauri/tauri.conf.json")).plugins?.updater;
  if (!updater?.pubkey || updater.pubkey === PUBKEY_PLACEHOLDER) problems.push("src-tauri/tauri.conf.json plugins.updater.pubkey is still the placeholder");
  if (updater?.requireSignedVersion !== true) problems.push("src-tauri/tauri.conf.json plugins.updater.requireSignedVersion must be true");
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = releaseProblems(new URL("..", import.meta.url).pathname, process.argv[2] ?? "");
  for (const p of problems) console.error(`✗ ${p}`);
  process.exit(problems.length ? 1 : 0);
}
