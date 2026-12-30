// The AI runner (docs/work/reference-code.md): its own container, beside the server, keeping the copies
// of the repositories people's agents read. It holds no server secret (no database, no credentials key,
// no session secret): the server sends the deploy keys a request needs. Only the server calls it, with
// AI_RUNNER_TOKEN.
//   AI_RUNNER_TOKEN   required, at least 32 characters (the server's AI_RUNNER_TOKEN)
//   AI_RUNNER_PORT    default 47830
//   AI_REPOS_DIR      the copies (a volume of its own, never backed up), default /app/ai-repos
//   AI_REPOS_MAX_GB   space for the copies people read, histories included, default 20
//   AI_REPO_MAX_GB    space one repository may take at its worst, while its next copy is made, default 8
//   AI_REPOS_RESERVE_GB  always left free on the disk: under it nothing new is made, default 10
//   AI_RUNNER_HOST    address to listen on, default 0.0.0.0 (its container's network); pnpm dev:ai-runner: 127.0.0.1
import { accessSync, constants } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createRunnerApp } from "./code/runner/app";
import { createCodeTools } from "./code/runner/codeTools";
import { createGit } from "./code/runner/git";
import { createLibrary } from "./code/runner/library";
import { stopStarted } from "./code/runner/machine";
import { proveArchive } from "./code/runner/archiveProof";

// `prove-archive <folder>`: whether this machine's git keeps what the archive people read promises
// (scripts/runner-image-check.mjs, inside the image). Nothing is served.
if (process.argv[2] === "prove-archive") {
  console.log(JSON.stringify(await proveArchive(process.argv[3] ?? "/tmp/archive-proof")));
  process.exit(0);
}

const token = (process.env.AI_RUNNER_TOKEN ?? "").trim();
if (token.length < 32) {
  console.error("[ai-runner] AI_RUNNER_TOKEN must be set (at least 32 characters, the same as the server's)");
  process.exit(1);
}
const root = (process.env.AI_REPOS_DIR ?? "").trim() || "/app/ai-repos";
const port = Number(process.env.AI_RUNNER_PORT || 47830);
const hostname = (process.env.AI_RUNNER_HOST ?? "").trim() || "0.0.0.0";
// Deploy keys are on disk only while git needs them: in memory where there is some (a container's /dev/shm).
const inMemory = (() => {
  try {
    accessSync("/dev/shm", constants.W_OK);
    return "/dev/shm/ikl-keys";
  } catch {
    return undefined;
  }
})();
/** A size in GB from the environment; what isn't one, or is under the least it may be, is the default. */
const gb = (name: string, byDefault: number, least: number): number => {
  const said = (process.env[name] ?? "").trim();
  return (said !== "" && Number(said) >= least ? Number(said) : byDefault) * 1024 ** 3;
};
const git = createGit({ root, keysDir: inMemory });
const library = createLibrary({ root, git, maxBytes: gb("AI_REPOS_MAX_GB", 20, 0.1), maxRepoBytes: gb("AI_REPO_MAX_GB", 8, 0.1), reserveBytes: gb("AI_REPOS_RESERVE_GB", 10, 0) });
await library.clean();

// What was left behind when the runner stopped mid-way: keys go, and the folders of a run of before 0.3.7 (their mirrors: library.clean).
for (const dir of ["runs", "keys"]) {
  for (const entry of await readdir(join(root, dir)).catch(() => [])) await rm(join(root, dir, entry), { recursive: true, force: true });
}
if (inMemory) await rm(inMemory, { recursive: true, force: true });

const { app, stop: finish, sweep } = createRunnerApp({ token, git, library, tools: createCodeTools() });
const server = serve({ fetch: app.fetch, port, hostname }, () => console.log(`[ai-runner] listening on ${hostname}:${port}`));

setInterval(sweep, 60_000).unref();

/** Readings under way are finished within this (the container's stop_grace_period is longer). */
const STOP_MS = 60_000;
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log("[ai-runner] stopping (readings under way are finished first)");
  const all = await finish(STOP_MS);
  if (!all) console.warn("[ai-runner] some readings were cut off: they are asked again");
  // The last answers are on their way out; nothing it started goes on without the runner, nor what a place just freed began.
  stopStarted();
  const over = () => {
    stopStarted();
    process.exit(0);
  };
  setTimeout(over, 2_000).unref();
  server.close(over);
  if ("closeIdleConnections" in server) server.closeIdleConnections();
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
