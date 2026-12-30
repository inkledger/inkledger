#!/usr/bin/env node
// Adds what one platform's build made to the tag's GitHub Release, which is out already
// (.github/workflows/ci.yml, "publish-*"): each platform is published when it is ready, whenever that is.
//
//   node scripts/release-publish.mjs <built-dir>          GH_TOKEN, GITHUB_REF_NAME (the tag)
//
// - A file already published is never replaced: people may have it, and latest.json carries its signature.
// - latest.json and SHA256SUMS are written again from what the release holds, not from this build. Two
//   platforms may finish together: each reads the release again after writing, and starts over when
//   there is more in it. latest.json goes last: what it lists can be downloaded.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseVersion, RELEASE_REPO, releaseAssets, releaseDownloadBase } from "../contracts/version.ts";
import { manifest, place } from "./updater-manifest.mjs";

const TRIES = 10;
const sha256 = text => createHash("sha256").update(text).digest("hex");

/** Uploads what the build made and the release lacks; the names uploaded. */
async function addFiles({ builtDir, version, gh, dir }) {
  const files = place({ builtDir, outDir: dir, version, partial: true });
  if (files.length === 0) throw new Error(`Nothing built under ${builtDir}`);
  const have = new Set((await gh.assets()).map(a => a.name));
  const added = [];
  for (const file of files.filter(f => !f.endsWith(".sig"))) {
    const sig = files.find(f => f === `${file}.sig`);
    // An archive without its signature was never announced (an upload cut half way): both again, of one build.
    if (have.has(basename(file)) && (!sig || have.has(basename(sig)))) continue;
    for (const f of sig ? [file, sig] : [file]) {
      await gh.upload(f);
      added.push(basename(f));
    }
  }
  return added;
}

/** latest.json and SHA256SUMS of what the release holds now. */
async function listing({ version, gh, assets }) {
  const names = releaseAssets(version);
  const held = assets.filter(a => a.name !== names.manifest && a.name !== names.sums).sort((a, b) => (a.name < b.name ? -1 : 1));
  const has = name => held.some(a => a.name === name);
  const sig = name => (has(name) && has(`${name}.sig`) ? gh.read(`${name}.sig`) : null);
  const [macArmSig, macIntelSig, windowsSig] = await Promise.all([sig(names.macArmUpdate), sig(names.macIntelUpdate), sig(names.windowsSetup)]);
  const announced = { [names.macArmUpdate]: macArmSig, [names.macIntelUpdate]: macIntelSig, [names.windowsSetup]: windowsSig };
  const files = held.map(a => a.name).filter(n => !n.endsWith(".sig") && announced[n] !== null);
  const latest = manifest({ version, base: releaseDownloadBase(version), notes: `inkledger ${version}`, pubDate: await gh.publishedAt(), macArmSig, macIntelSig, windowsSig, files });
  return { latest: JSON.stringify(latest, null, 2) + "\n", sums: held.map(a => `${a.sha256}  ${a.name}\n`).join("") };
}

/** Publishes a build's files, then the listing, until it says all the release holds. */
export async function publish({ builtDir, version, gh, dir }) {
  if (!parseVersion(version)) throw new Error(`Not a release version: ${version}`);
  const names = releaseAssets(version);
  const added = await addFiles({ builtDir, version, gh, dir });
  let last = null;
  for (let i = 0; i < TRIES; i++) {
    const { latest, sums } = await listing({ version, gh, assets: await gh.assets() });
    try {
      for (const [name, body] of [[names.sums, sums], [names.manifest, latest]]) {
        writeFileSync(join(dir, name), body);
        await gh.upload(join(dir, name));
      }
    } catch (e) {
      // Another platform replacing the same file at the same moment.
      last = e;
      continue;
    }
    const after = await gh.assets();
    const now = await listing({ version, gh, assets: after });
    const holds = (name, body) => after.find(a => a.name === name)?.sha256 === sha256(body);
    if (now.latest === latest && holds(names.manifest, latest) && holds(names.sums, sums)) return added;
    last = new Error("the release changed meanwhile");
  }
  throw new Error(`latest.json could not be settled after ${TRIES} tries`, { cause: last });
}

/** The tag's release through the gh command. */
export function github(tag) {
  const gh = (...args) => {
    const r = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || String(r.error ?? "")).trim()}`);
    return r.stdout;
  };
  const release = () => JSON.parse(gh("api", `repos/${RELEASE_REPO}/releases/tags/${tag}`));
  return {
    publishedAt: async () => release().published_at,
    assets: async () =>
      release()
        .assets.filter(a => a.state === "uploaded")
        .map(a => {
          if (!a.digest?.startsWith("sha256:")) throw new Error(`GitHub gives no SHA-256 for ${a.name}`);
          return { name: a.name, sha256: a.digest.slice("sha256:".length) };
        }),
    read: async name => gh("release", "download", tag, "--repo", RELEASE_REPO, "--pattern", name, "--output", "-"),
    upload: async file => void gh("release", "upload", tag, file, "--repo", RELEASE_REPO, "--clobber"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [builtDir] = process.argv.slice(2);
  const tag = process.env.GITHUB_REF_NAME ?? "";
  if (!builtDir || !tag.startsWith("v")) {
    console.error("usage: GITHUB_REF_NAME=v<x.y.z> node scripts/release-publish.mjs <built-dir>");
    process.exit(2);
  }
  const dir = mkdtempSync(join(tmpdir(), "ikl-publish-"));
  try {
    const added = await publish({ builtDir, version: tag.slice(1), gh: github(tag), dir });
    console.log(added.length ? `Published: ${added.join(", ")}` : "Already published: nothing added");
    console.log(readFileSync(join(dir, "latest.json"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
