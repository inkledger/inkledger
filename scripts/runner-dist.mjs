#!/usr/bin/env node
// node scripts/runner-dist.mjs <out>: the AI runner's files for its image (Dockerfile, target runner),
// taken from a built checkout: dist/ai-runner.js (bundled whole, the Agent SDK's JavaScript inside) is
// moved to <out>/dist, so the server image's dist/ stays as it was; Claude Code's binary package for
// this platform (Alpine: the musl build) is copied to <out>/node_modules, where the bundled SDK looks
// for it beside the file. Its version is the one pnpm-lock.yaml pins (package.json devDependencies).
// An image for another processor than the build stage's (TARGETARCH, scripts/deploy/package.mjs on a
// Mac) takes that platform's package from the registry, checked against the lock file's hash.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: node scripts/runner-dist.mjs <out>");
const root = join(import.meta.dirname, "..");
const bundle = join(root, "dist", "ai-runner.js");
if (!existsSync(bundle)) throw new Error("runner-dist: dist/ai-runner.js is missing (pnpm build first)");

// The SDK's platform packages are its siblings in pnpm's store (optional dependencies, the matching one installed).
const sdk = realpathSync(join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk"));
const scope = dirname(sdk);
const libc = process.report?.getReport?.().header?.glibcVersionRuntime ? "" : "-musl";
// Docker's names for processors, as Node says them.
const arch = { amd64: "x64", arm64: "arm64" }[process.env.TARGETARCH ?? ""] ?? process.arch;
const name = `claude-agent-sdk-${process.platform}-${arch}${process.platform === "linux" ? libc : ""}`;
const target = join(out, "node_modules", "@anthropic-ai", name);

mkdirSync(join(out, "dist"), { recursive: true });
renameSync(bundle, join(out, "dist", "ai-runner.js"));
if (arch === process.arch) {
  if (!readdirSync(scope).includes(name)) throw new Error(`runner-dist: @anthropic-ai/${name} is not installed (found: ${readdirSync(scope).join(", ")})`);
  cpSync(join(scope, name), target, { recursive: true, dereference: true });
} else fetchPackage();
console.log(`runner-dist: ${join(out, "dist", "ai-runner.js")} and @anthropic-ai/${name}`);

function fetchPackage() {
  const { version } = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"));
  const id = `@anthropic-ai/${name}@${version}`;
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const pinned = lock.split(`'${id}':\n`)[1]?.match(/^ +resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)/)?.[1];
  if (!pinned) throw new Error(`runner-dist: pnpm-lock.yaml has no hash for ${id}`);
  const work = mkdtempSync(join(tmpdir(), "ikl-runner-"));
  try {
    const file = execFileSync("npm", ["pack", id, "--silent", "--pack-destination", work], { encoding: "utf8" }).trim();
    const got = `sha512-${createHash("sha512").update(readFileSync(join(work, file))).digest("base64")}`;
    if (got !== pinned) throw new Error(`runner-dist: ${id} is not the package pnpm-lock.yaml pins`);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", join(work, file), "-C", target, "--strip-components=1"]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
