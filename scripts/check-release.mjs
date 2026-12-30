#!/usr/bin/env node
// Before a tag's release (.github/workflows/ci.yml, "Check release version"): the tag, package.json,
// src-tauri/Cargo.toml and inkledger.minClient agree, and the desktop updater has its real public key.
//
//   node scripts/check-release.mjs v0.3.1
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareVersions, parseVersion } from "../contracts/version.ts";
import { MAC_BUILDS } from "./updater-manifest.mjs";

/** The placeholder tauri.conf.json carries until the updater key is made (docs/native.md "Release keys"). */
export const PUBKEY_PLACEHOLDER = "REPLACE_BEFORE_TAG_WITH_THE_UPDATER_PUBLIC_KEY";

/**
 * Whether `pubkey` is what `tauri signer generate` prints: base64 of a minisign public key file
 * ("untrusted comment: …" then the key: base64 of "Ed", an 8-byte key id and a 32-byte Ed25519 key).
 */
export function isMinisignPubkey(pubkey) {
  if (typeof pubkey !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(pubkey)) return false;
  const lines = Buffer.from(pubkey, "base64").toString("utf8").split("\n");
  if (!lines[0]?.startsWith("untrusted comment:") || !/^[A-Za-z0-9+/]+={0,2}$/.test(lines[1]?.trim() ?? "")) return false;
  const key = Buffer.from(lines[1].trim(), "base64");
  return key.length === 42 && key.subarray(0, 2).toString("latin1") === "Ed";
}

/** The app builds, a job each, each with its publish-<name>. */
const APPS = ["macos-arm", "macos-intel", "windows", "android"];

/**
 * The tag's jobs in their order: the GitHub Release once the code has passed, before the image that
 * says it is released, and that image before the deployment; each app published on its own, so none
 * holds up the release or another app. `needs` maps each job to the jobs it waits for.
 */
export function orderProblems(needs) {
  const problems = [];
  const waits = (job, on) => (needs[job] ?? []).includes(on);
  for (const gate of ["e2e", "audit"]) if (!waits("release", gate)) problems.push(`release must wait for ${gate}`);
  for (const app of APPS) {
    for (const on of ["release", app]) if (!waits(`publish-${app}`, on)) problems.push(`publish-${app} must wait for ${on}`);
    if (!waits(app, "check")) problems.push(`${app} must wait for check`);
    for (const job of ["release", "image", ...APPS.flatMap(a => (a === app ? [] : [a, `publish-${a}`]))]) if (waits(job, app)) problems.push(`${job} must not wait for ${app}`);
  }
  // native runs on a Mac: only the Mac apps wait for one.
  for (const job of ["windows", "android", "release", "image"]) if (waits(job, "native")) problems.push(`${job} must not wait for native (a Mac runner)`);
  if (!waits("image", "release")) problems.push("image must wait for release (it is published as released)");
  if (!waits("deploy", "image")) problems.push("deploy must wait for image");
  if (waits("release", "image")) problems.push("release must not wait for image (it would publish the image first)");
  return problems;
}

/** Each job's `needs` in a workflow file (a list or a single name), read without a YAML parser. */
export function jobNeeds(workflow) {
  const start = /^jobs:\s*$/m.exec(workflow);
  if (!start) return {};
  const jobs = workflow.slice(start.index);
  const needs = {};
  let job = null;
  for (const line of jobs.split("\n")) {
    const name = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1];
    if (name) job = name;
    const list = /^ {4}needs:\s*(.+)$/.exec(line)?.[1];
    if (job && list) needs[job] = list.replace(/[[\]]/g, "").split(",").map(s => s.trim()).filter(Boolean);
  }
  return needs;
}

/** One job's lines in a workflow file (from "  <job>:" to the next job), read without a YAML parser. */
function jobText(workflow, job) {
  const lines = workflow.split("\n");
  const start = lines.findIndex(l => l === `  ${job}:` || l.startsWith(`  ${job}: `));
  if (start === -1) return "";
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

/**
 * Each Mac's app is built apart (no universal app): a job per architecture, named as the artifact
 * the release reads (scripts/updater-manifest.mjs MAC_BUILDS) and built for its target.
 */
export function desktopProblems(workflow) {
  return Object.values(MAC_BUILDS)
    .map(b => ({ name: b.artifact.replace(/^app-/, ""), target: b.target }))
    .filter(({ name, target }) => {
      const text = jobText(workflow, name);
      return !(new RegExp(`^ {6}APP_NAME: ${name}$`, "m").test(text) && new RegExp(`^ {6}APP_ARGS: .*--target ${target}\\b`, "m").test(text));
    })
    .map(({ name, target }) => `${name} must build its app (--target ${target})`);
}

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
  else if (!isMinisignPubkey(updater.pubkey)) problems.push("src-tauri/tauri.conf.json plugins.updater.pubkey is not a minisign public key (pnpm tauri signer generate)");
  const workflow = read(".github/workflows/ci.yml");
  problems.push(...[...orderProblems(jobNeeds(workflow)), ...desktopProblems(workflow)].map(p => `ci.yml: ${p}`));
  if (updater?.requireSignedVersion !== true) problems.push("src-tauri/tauri.conf.json plugins.updater.requireSignedVersion must be true");
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = releaseProblems(new URL("..", import.meta.url).pathname, process.argv[2] ?? "");
  for (const p of problems) console.error(`✗ ${p}`);
  process.exit(problems.length ? 1 : 0);
}
