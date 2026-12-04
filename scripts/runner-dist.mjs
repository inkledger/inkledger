#!/usr/bin/env node
// node scripts/runner-dist.mjs <out>: the AI runner's files for its image (Dockerfile, target runner),
// taken from a built checkout: dist/ai-runner.js (bundled whole, the Agent SDK's JavaScript inside) is
// moved to <out>/dist, so the server image's dist/ stays as it was; Claude Code's binary package for
// this platform (Alpine: the musl build) is copied to <out>/node_modules, where the bundled SDK looks
// for it beside the file. Its version is the one pnpm-lock.yaml pins (package.json devDependencies).
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync } from "node:fs";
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
const name = `claude-agent-sdk-${process.platform}-${process.arch}${process.platform === "linux" ? libc : ""}`;
const found = readdirSync(scope).find((n) => n === name);
if (!found) throw new Error(`runner-dist: @anthropic-ai/${name} is not installed (found: ${readdirSync(scope).join(", ")})`);

mkdirSync(join(out, "dist"), { recursive: true });
renameSync(bundle, join(out, "dist", "ai-runner.js"));
cpSync(join(scope, found), join(out, "node_modules", "@anthropic-ai", found), { recursive: true, dereference: true });
console.log(`runner-dist: ${join(out, "dist", "ai-runner.js")} and @anthropic-ai/${found}`);
