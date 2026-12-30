#!/usr/bin/env node
// Packs one commit for a server without git, a registry or a checkout: a single
// inkledger-<sha>.tar.gz with the images (docker save), the compose files, the update scripts and
// install.sh, which root runs there (docs/self-hosting.md, "From a package").
//
//   node scripts/deploy/package.mjs [--commit HEAD] [--repo .] [--platform linux/amd64] [--out release/deploy] [--released yes|no]
//
// A release is made in this order: the tag, CI green on it (which publishes the images and the desktop
// app), then this package from that tag, then install.sh on the server. Packed before the release is
// published, the server never offers the apps their update.
//
// Only what is committed goes in: the tree comes from git archive, never from the working folder.
// Whether the commit is a published release is asked of GitHub (the apps are told to update only then);
// without an answer nothing is packed, unless --released says it.
// The build stage runs on this machine's own platform; only the last stage is emulated (Dockerfile).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { imagesOf, PACKAGE_FILES, refusedIn, releaseOf } from "./package-plan.mjs";

const { values: o } = parseArgs({
  options: { commit: { type: "string", default: "HEAD" }, repo: { type: "string", default: "." }, platform: { type: "string", default: "linux/amd64" }, out: { type: "string", default: "release/deploy" }, released: { type: "string" } },
});
const repo = resolve(o.repo);
if (!/^linux\/(amd64|arm64)$/.test(o.platform)) throw new Error("package: --platform is linux/amd64 or linux/arm64");
if (o.released !== undefined && !/^(yes|no)$/.test(o.released)) throw new Error("package: --released is yes or no");

// Another checkout's variables (a git hook's) never choose the repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const git = (...args) => {
  const r = spawnSync("git", ["-C", repo, "--no-replace-objects", ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`package: git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
};
const run = (cmd, args) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", env });
  if (r.status !== 0) throw new Error(`package: ${cmd} ${args[0]} failed (${r.status ?? r.signal})`);
};
const sha256 = (file) =>
  new Promise((done, failed) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("end", () => done(h.digest("hex"))).on("error", failed);
  });

if (o.commit.startsWith("-")) throw new Error("package: --commit is a commit, not an option");
const commit = git("rev-parse", "--verify", "--end-of-options", `${o.commit}^{commit}`);
const short = commit.slice(0, 12);
const work = mkdtempSync(join(tmpdir(), "ikl-package-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

console.log(`Packing ${short}: ${git("log", "-1", "--format=%s", commit)}`);
const tree = join(work, "tree");
mkdirSync(tree);
run("git", ["-C", repo, "--no-replace-objects", "archive", "--format=tar", "-o", join(work, "tree.tar"), commit]);
run("tar", ["-xf", join(work, "tree.tar"), "-C", tree]);
for (const f of PACKAGE_FILES) if (!existsSync(join(tree, f))) throw new Error(`package: ${short} has no ${f}: it is older than the packages`);

const { version } = JSON.parse(readFileSync(join(tree, "package.json"), "utf8"));
const release = o.released ? { released: o.released === "yes", why: "as --released says" } : await releaseOf({ version, commit, fetch });
const releaseNote = release.released ? `Released: the apps will offer the update to ${version} (${release.why})` : `Not a release: the apps will not offer an update to ${version} (${release.why})`;
console.log(releaseNote);

const machine = `linux/${process.arch === "arm64" ? "arm64" : "amd64"}`;
const images = imagesOf(short);
const build = (target, ref) =>
  run("docker", ["buildx", "build", "--load", "--provenance=false", "--platform", o.platform, "--build-arg", `INKLEDGER_BUILD_PLATFORM=${machine}`, "--build-arg", `INKLEDGER_COMMIT=${commit}`, "--build-arg", `INKLEDGER_RELEASED=${release.released ? 1 : 0}`, ...(target ? ["--target", target] : []), "-t", ref, tree]);
build(null, images.app);
build("proxy", images.proxy);
// Loaded on every server, run only where code reading is on (install.sh --enable-code).
build("runner", images.runner);

const name = `inkledger-${short}`;
const dir = join(work, name);
mkdirSync(dir);
for (const f of PACKAGE_FILES) cpSync(join(tree, f), join(dir, f), { recursive: true });
run("docker", ["save", "-o", join(dir, "images.tar"), ...Object.values(images)]);
writeFileSync(join(dir, "COMMIT"), `${commit}\n`);
writeFileSync(join(dir, "PLATFORM"), `${o.platform}\n`);

const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => relative(dir, join(e.parentPath, e.name))).sort();
const refused = refusedIn(files);
if (refused.length) throw new Error(`package: secrets don't travel in a package: ${refused.join(", ")}`);
const sums = [];
for (const f of files) sums.push(`${await sha256(join(dir, f))}  ${f}\n`);
writeFileSync(join(dir, "SHA256SUMS"), sums.join(""));

const out = resolve(o.out);
mkdirSync(out, { recursive: true });
const file = join(out, `${name}.tar.gz`);
// --no-xattrs: a Mac's own attributes make the server's tar complain.
run("tar", ["--no-xattrs", "-czf", `${file}.next`, "-C", work, name]);
renameSync(`${file}.next`, file);
// Tags of this machine's Docker: another platform's image must not be taken for one to run here.
spawnSync("docker", ["rmi", ...Object.values(images)], { stdio: "ignore" });
console.log(`✓ ${file} (${(statSync(file).size / 1024 / 1024).toFixed(0)} MB, ${o.platform})\n  sha256 ${await sha256(file)}\n  ${releaseNote}`);
