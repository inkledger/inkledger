#!/usr/bin/env node
// pnpm dev:ai-runner: the AI runner (api/ai-runner.ts) beside the dev server, as its container runs
// it: with none of the server's secrets. Only AI_RUNNER_TOKEN is taken from .env (the dev server's
// AI_RUNNER_TOKEN, with AI_RUNNER_URL=http://127.0.0.1:47830 there); everything else in .env and in
// this shell stays out of its environment. Mirrors and run folders go under data/ai-repos.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";

const root = join(import.meta.dirname, "..");
const file = join(root, ".env");
const dotenv = existsSync(file) ? parse(readFileSync(file)) : {};
const token = (dotenv.AI_RUNNER_TOKEN ?? "").trim();
if (token.length < 32) {
  console.error("[dev:ai-runner] set AI_RUNNER_TOKEN (at least 32 characters) and AI_RUNNER_URL=http://127.0.0.1:47830 in .env, then restart the dev server");
  process.exit(1);
}
const env = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: process.env.HOME ?? root,
  AI_RUNNER_TOKEN: token,
  AI_RUNNER_HOST: "127.0.0.1",
  AI_RUNNER_PORT: (dotenv.AI_RUNNER_PORT ?? "").trim() || "47830",
  AI_REPOS_DIR: join(root, "data", "ai-repos"),
};
const child = spawn(join(root, "node_modules", ".bin", "tsx"), [join(root, "api", "ai-runner.ts")], { env, stdio: "inherit", cwd: root });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
