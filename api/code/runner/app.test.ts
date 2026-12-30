import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunnerApp, type RunnerAppOptions } from "./app";
import { createGit } from "./git";
import { RUNNER_PROTOCOL, type Remote } from "./protocol";

// The runner over HTTP (Hono's fetch, no port): the token checked, host keys and Try access.
const TOKEN = "t".repeat(40);
const base = mkdtempSync(join(tmpdir(), "ikl-runner-"));
const src = join(base, "src");
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

beforeAll(() => {
  mkdirSync(join(src, "src"), { recursive: true });
  writeFileSync(join(src, "src/app.ts"), "export const app = 1;\n");
  gitIn(src, "init", "-q", "-b", "main");
  gitIn(src, "add", "-A");
  gitIn(src, "commit", "-q", "-m", "one");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL";
const repo = (): Remote => ({ url: "file://" + src, host: "git.example.test", ip: "10.0.0.7", port: 22, hostKey: HOST_KEY, privateKey: "unused", branch: null });

const runner = (root: string, over: Partial<RunnerAppOptions> = {}) => createRunnerApp({ token: TOKEN, git: createGit({ root, protocol: "file" }), ...over });
const post = (app: ReturnType<typeof runner>["app"], path: string, body: unknown, o: { token?: string } = {}) =>
  app.fetch(new Request("http://runner" + path, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${o.token ?? TOKEN}`, "content-type": "application/json" } }));

// Real git processes: a ceiling above the default for a full parallel suite's load (never a wait).
describe("the AI runner", { timeout: 60_000 }, () => {
  it("refuses a request without its token; health says the protocol; no job is taken any more", async () => {
    const { app } = runner(join(base, "r0"));
    expect((await app.fetch(new Request("http://runner/health"))).status).toBe(401);
    expect((await post(app, "/test", repo(), { token: "x".repeat(40) })).status).toBe(401);
    const health = await app.fetch(new Request("http://runner/health", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(await health.json()).toEqual({ ok: true, protocol: RUNNER_PROTOCOL });
    expect((await post(app, "/jobs", {})).status).toBe(404);
  });

  it("host keys as the host shows them, with fingerprints; Try access", async () => {
    const scan = async () => `# 10.0.0.7:22 SSH-2.0-OpenSSH_9.6\n10.0.0.7 ${HOST_KEY}\n10.0.0.7 junk\n`;
    const { app } = runner(join(base, "r1"), { scan });
    const keys = (await (await post(app, "/hostkeys", { host: "git.example.test", ip: "10.0.0.7", port: 22 })).json()) as { keys: { key: string; fingerprint: string }[] };
    expect(keys.keys).toHaveLength(1);
    expect(keys.keys[0].key).toBe(HOST_KEY);
    expect(keys.keys[0].fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect((await post(app, "/hostkeys", { host: "-oProxyCommand=x", ip: "10.0.0.7", port: 22 })).status).toBe(400);
    expect(await (await post(app, "/test", repo())).json()).toEqual({ ok: true, commit: gitIn(src, "rev-parse", "HEAD") });
  });
});
