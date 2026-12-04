// The AI runner (docs/work/ai-layer.md §4, batch 6): its own container, beside the server, for issue
// planning paid with an API key (the organisation's or a person's). It holds no server secret (no
// database, no credentials key, no session secret): the server sends, per job, the API key and the
// deploy keys that job needs. Only the server calls it, with AI_RUNNER_TOKEN.
//   AI_RUNNER_TOKEN   required, at least 32 characters (the server's AI_RUNNER_TOKEN)
//   AI_RUNNER_PORT    default 47830
//   AI_REPOS_DIR      mirrors and run folders (a volume of its own, never backed up), default /app/ai-repos
//   AI_RUNNER_JOBS    jobs at once, default 2
//   AI_RUNNER_CLAUDE_BIN  Claude Code's binary, when not the one installed beside this file (optional)
//   AI_RUNNER_HOST    address to listen on, default 0.0.0.0 (its container's network); pnpm dev:ai-runner: 127.0.0.1
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createRunnerApp } from "./ai/runner/app";
import { createGit } from "./ai/runner/git";

const token = (process.env.AI_RUNNER_TOKEN ?? "").trim();
if (token.length < 32) {
  console.error("[ai-runner] AI_RUNNER_TOKEN must be set (at least 32 characters, the same as the server's)");
  process.exit(1);
}
const root = (process.env.AI_REPOS_DIR ?? "").trim() || "/app/ai-repos";
const port = Number(process.env.AI_RUNNER_PORT || 47830);
const hostname = (process.env.AI_RUNNER_HOST ?? "").trim() || "0.0.0.0";
const capacity = Math.max(1, Math.min(8, Number(process.env.AI_RUNNER_JOBS || 2)));
const path = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
// A stand-in for Anthropic: tests only (the e2e's simulator); never set in a deployment.
const claudeApiUrl = (process.env.AI_RUNNER_CLAUDE_URL ?? "").trim() || null;
const executable = (process.env.AI_RUNNER_CLAUDE_BIN ?? "").trim() || null;

// What a run left behind when the runner stopped mid-way: run folders and keys go (mirrors stay).
for (const dir of ["runs", "keys"]) {
  for (const entry of await readdir(join(root, dir)).catch(() => [])) await rm(join(root, dir, entry), { recursive: true, force: true });
}

const { app, running } = createRunnerApp({ token, root, git: createGit({ root }), query, capacity, path, claudeApiUrl, executable });
const server = serve({ fetch: app.fetch, port, hostname }, () => console.log(`[ai-runner] listening on ${hostname}:${port}, ${capacity} job(s) at once`));

const stop = () => {
  console.log(`[ai-runner] stopping (${running()} run(s) under way are cut off; the server queues them again)`);
  server.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
