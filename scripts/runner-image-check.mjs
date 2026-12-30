#!/usr/bin/env node
// node scripts/runner-image-check.mjs <runner image> [<server image>]: the AI runner's image as it runs
// (CI's docker job and pnpm ci:local). No dependency but docker: a git host over ssh (an Alpine sshd
// with a repository and a deploy key made here), a stand-in for Anthropic that refuses every key, and
// the runner. Checked: its tools are there, no server secret in its environment, /health only with
// its token, the host's keys as the host shows them, Try access (works; another host key → hostKey;
// another deploy key → repoAuth), and one job end to end: the repository checked out over ssh with
// the paths denied never fetched, Claude Code started (the musl binary) with the job's key and
// refused by the stand-in → credential, the run folder and keys gone after. With a server image: it
// carries none of the runner (no ai-runner.js, no Agent SDK). Last, the archive people read history from
// holds with the image's own git what archive.test.ts asks of this machine's (api/code/runner/archiveProof.ts).
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [image, serverImage] = process.argv.slice(2);
if (!image) throw new Error("usage: node scripts/runner-image-check.mjs <runner image> [<server image>]");
const id = randomBytes(3).toString("hex");
const n = { net: `ikl-rc-${id}`, git: `ikl-rc-git-${id}`, claude: `ikl-rc-claude-${id}`, runner: `ikl-rc-runner-${id}` };
const TOKEN = randomBytes(24).toString("hex");
const API_KEY = "sk-ant-runner-check-key-" + randomBytes(4).toString("hex");

const docker = (...a) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** The protocol this checkout's runner speaks (api/code/runner/protocol.ts). */
const PROTOCOL = Number(/export const RUNNER_PROTOCOL = (\d+);/.exec(readFileSync(new URL("../api/code/runner/protocol.ts", import.meta.url), "utf8"))?.[1]);
const quiet = (...a) => spawnSync("docker", a, { encoding: "utf8" });
const ok = (cond, what, detail = "") => {
  if (!cond) throw new Error(`runner-image-check: ${what}${detail ? `\n${detail}` : ""}`);
  console.log(`ok - ${what}`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 90_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`runner-image-check: ${what} not within ${ms / 1000} s`);
    await pause(500);
  }
}

// The git host: an sshd with one bare repository (a denied folder and a .claude folder in it) and the deploy key.
const GIT_HOST = `set -e
apk add --no-cache openssh git >/dev/null
ssh-keygen -A >/dev/null
# As git hosts do: the client's protocol version taken (v2: blobs fetched on demand, the denied ones never).
echo 'AcceptEnv GIT_PROTOCOL' >> /etc/ssh/sshd_config
adduser -D -s /usr/bin/git-shell git
sed -i 's/^git:!/git:*/' /etc/shadow
mkdir -p /home/git/.ssh && printf '%s\\n' "$DEPLOY_PUB" > /home/git/.ssh/authorized_keys
chown -R git:git /home/git/.ssh && chmod 700 /home/git/.ssh && chmod 600 /home/git/.ssh/authorized_keys
mkdir -p /srv/src/src /srv/src/secrets /srv/src/.claude && cd /srv/src
echo 'export const app = 1;' > src/app.ts && echo 'password: SENTINEL' > secrets/db.yml && echo '{}' > .claude/settings.json
git init -q -b main && git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m one
git clone -q --bare /srv/src /srv/git/shop.git && git -C /srv/git/shop.git config uploadpack.allowFilter true && chown -R git:git /srv/git
touch /ready
exec /usr/sbin/sshd -D -e`;

// Anthropic, as far as this check needs it: every key refused, each request's key ending logged.
const CLAUDE_STAND_IN = `require("node:http").createServer((req, res) => {
  const key = String(req.headers["x-api-key"] ?? "");
  console.log("request " + req.method + " " + req.url + " key " + (key ? key.slice(-4) : "none"));
  req.resume();
  res.writeHead(401, { "content-type": "application/json", "request-id": "req_check" });
  res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
}).listen(8080);`;

const keypair = () => {
  const out = docker("run", "--rm", "--entrypoint", "sh", image, "-c", "ssh-keygen -q -t ed25519 -N '' -C check -f /tmp/k && cat /tmp/k && echo '#PUB' && cat /tmp/k.pub");
  const [priv, pub] = out.split("#PUB\n");
  return { priv: priv.trim() + "\n", pub: pub.trim() };
};

/** The compose files as the stack runs them: the runner on its own network with its own env file, no port, apart from the database. */
function composeChecks() {
  const root = new URL("..", import.meta.url).pathname;
  for (const file of ["deploy/staging.yml", "docker-compose.yml"]) {
    const cfg = JSON.parse(execFileSync("docker", ["compose", "-p", "ikl-runner-check", "-f", file, "--profile", "ai", "config", "--no-env-resolution", "--format", "json"], { cwd: root, encoding: "utf8", env: { ...process.env, INKLEDGER_ENV_FILE: "/dev/null" } }));
    const runner = cfg.services["ai-runner"];
    const files = (runner.env_file ?? []).map((f) => f.path.split("/").pop());
    ok(files.length === 1 && files[0] === ".env.ai-runner" && runner.env_file[0].required === false, `${file}: the runner reads .env.ai-runner alone (and runs without one only when started by hand)`, JSON.stringify(runner.env_file));
    const sizes = ["AI_RUNNER_JOBS", "AI_REPOS_MAX_GB", "AI_REPO_MAX_GB", "AI_REPOS_RESERVE_GB"];
    ok(Object.keys(runner.environment ?? {}).every((k) => sizes.includes(k)), `${file}: no other variable given to the runner`, JSON.stringify(runner.environment));
    ok(!runner.ports?.length, `${file}: no port of the runner on the host`);
    ok(Object.keys(runner.networks ?? {}).join() === "ai" && !Object.keys(cfg.services.db.networks ?? {}).includes("ai") && Object.keys(cfg.services.inkledger.networks ?? {}).includes("ai"), `${file}: the runner on its own network, with the app and without the database`);
    ok(runner.profiles?.includes("ai") && runner.volumes?.some((v) => v.target === "/app/ai-repos" && v.source === "inkledger-ai-repos"), `${file}: behind the "ai" profile, its mirrors in a volume of their own`);
    const app = cfg.services.inkledger.environment ?? {};
    ok(app.AI_RUNNER_CALLBACK_URL === `http://${cfg.services.inkledger.container_name}:${app.PORT}`, `${file}: the runner calls the app back by its name on the "ai" network, at its own port`, JSON.stringify(app));
  }
}

const cleanup = () => {
  quiet("rm", "-f", n.git, n.claude, n.runner);
  quiet("network", "rm", n.net);
};

try {
  composeChecks();
  cleanup();
  docker("network", "create", n.net);
  const deploy = keypair();
  const other = keypair();
  docker("run", "-d", "--name", n.git, "--network", n.net, "-e", `DEPLOY_PUB=${deploy.pub}`, "alpine:3", "sh", "-c", GIT_HOST);
  docker("run", "-d", "--name", n.claude, "--network", n.net, "--entrypoint", "node", image, "-e", CLAUDE_STAND_IN);
  docker("run", "-d", "--name", n.runner, "--network", n.net, "-p", "127.0.0.1::47830", "-e", `AI_RUNNER_TOKEN=${TOKEN}`, "-e", `AI_RUNNER_CLAUDE_URL=http://${n.claude}:8080`, image);
  const port = docker("port", n.runner, "47830").split("\n")[0].split(":").pop();
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const post = (path, body) => fetch(base + path, { method: "POST", headers: auth, body: JSON.stringify(body) });

  await until("the runner answering", async () => (await fetch(base + "/health", { headers: auth })).ok);
  await until("the git host ready", async () => quiet("exec", n.git, "test", "-f", "/ready").status === 0);

  const tools = quiet("exec", n.runner, "sh", "-c", "for t in git ssh ssh-keyscan ssh-keygen bash rg; do command -v $t >/dev/null || echo missing $t; done");
  ok(tools.status === 0 && tools.stdout.trim() === "", "git, ssh, ssh-keyscan, bash and ripgrep in the image", tools.stdout);
  const env = docker("exec", n.runner, "env");
  ok(!/^(DATABASE_URL|SESSION_SECRET|CREDENTIALS_KEY|ANTHROPIC_API_KEY)=/m.test(env), "no server secret and no API key in its environment");
  ok((await fetch(base + "/health")).status === 401, "/health refused without the token");
  const health = await (await fetch(base + "/health", { headers: auth })).json();
  ok(health.ok === true && health.protocol === PROTOCOL, `/health with the token (protocol ${PROTOCOL})`, JSON.stringify(health));
  const check = JSON.parse(docker("inspect", "-f", "{{json .Config.Healthcheck.Test}}", n.runner));
  ok(check[0] === "CMD-SHELL" && quiet("exec", n.runner, "sh", "-c", check[1]).status === 0, "the image's health check passes");

  const ip = docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${n.net}").IPAddress}}`, n.git);
  const hostKey = docker("exec", n.git, "cat", "/etc/ssh/ssh_host_ed25519_key.pub").split(" ").slice(0, 2).join(" ");
  const shown = await (await post("/hostkeys", { host: "git.check", ip, port: 22 })).json();
  ok(shown.keys?.some((k) => k.key === hostKey && /^SHA256:/.test(k.fingerprint)), "the host's keys as it shows them (ssh-keyscan)", JSON.stringify(shown));

  const head = docker("exec", "-u", "git", n.git, "git", "-C", "/srv/git/shop.git", "rev-parse", "HEAD");
  const repo = { url: "ssh://git@git.check:22/srv/git/shop.git", host: "git.check", ip, port: 22, hostKey, privateKey: deploy.priv, branch: null };
  const tried = await (await post("/test", repo)).json();
  ok(tried.ok === true && tried.commit === head, "Try access over ssh with the deploy key and the pinned host key", JSON.stringify(tried));
  const wrongHost = await (await post("/test", { ...repo, hostKey: other.pub.split(" ").slice(0, 2).join(" ") })).json();
  ok(wrongHost.ok === false && wrongHost.code === "hostKey", "another host key: refused as hostKey", JSON.stringify(wrongHost));
  const wrongKey = await (await post("/test", { ...repo, privateKey: other.priv })).json();
  ok(wrongKey.ok === false && wrongKey.code === "repoAuth", "another deploy key: refused as repoAuth", JSON.stringify(wrongKey));

  const job = {
    runId: 1,
    apiKey: API_KEY,
    model: "claude-opus-5-5",
    system: "Read-only planning check.",
    prompt: "Plan nothing.",
    schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
    deny: ["secrets/**"],
    repos: [{ label: "shop", ...repo }],
    maxTurns: 5,
    maxBudgetUsd: 1,
    timeoutMs: 180_000,
  };
  const res = await post("/jobs", job);
  const events = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(events.some((e) => e.type === "progress" && e.phase === "agent"), "a job: the repository checked out over ssh, then Claude Code", JSON.stringify(events));
  ok(events.at(-1)?.type === "failed" && events.at(-1)?.code === "credential", "Claude Code started with the job's key, refused by Anthropic's stand-in: credential", JSON.stringify(events.at(-1)));
  // With databases: Claude Code (the musl binary) starts with the run's ikl-db server connected and its two
  // tools exactly (else the runner stops it as "agent"), then meets the refused key like any run.
  const withData = await post("/jobs", { ...job, runId: 2, data: { url: "http://127.0.0.1:9/api/ai/runs/2/db", token: "d".repeat(43), sources: [{ name: "Orders", rows: true }] } });
  const dataEvents = (await withData.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(dataEvents.at(-1)?.type === "failed" && dataEvents.at(-1)?.code === "credential", "a job with databases: Claude Code started with the ikl-db tools, then the key refused: credential", JSON.stringify(dataEvents.at(-1)));
  const seen = docker("logs", n.claude);
  const asked = seen.split("\n").filter((l) => l.startsWith("request "));
  ok(asked.some((l) => l.endsWith(`key ${API_KEY.slice(-4)}`)) && asked.every((l) => l.endsWith(`key ${API_KEY.slice(-4)}`) || l.endsWith("key none")), "Anthropic's stand-in saw the job's key and no other", seen);

  const left = docker("exec", n.runner, "sh", "-c", "ls -A /app/ai-repos/runs /app/ai-repos/keys 2>/dev/null | grep -v ':$' | grep -c . || true");
  ok(left.trim() === "0", "the run folder and the keys gone after the job");
  const denied = docker("exec", "-u", "git", n.git, "git", "-C", "/srv/git/shop.git", "rev-parse", "HEAD:secrets/db.yml");
  const present = docker("exec", n.runner, "sh", "-c", "for m in /app/ai-repos/mirrors/*.git; do git -C \"$m\" cat-file --batch-all-objects --batch-check='%(objectname)'; done");
  ok(present.length > 0 && !present.includes(denied), "the denied file's content never fetched into the mirror");

  const proved = JSON.parse(docker("exec", n.runner, "node", "dist/ai-runner.js", "prove-archive", "/tmp/proof"));
  ok(proved.problems.length === 0 && proved.commands > 300, `nothing that may not be read comes out of the archive (${proved.git}, ${proved.commands} commands)`, proved.problems.join("\n"));

  if (serverImage) {
    const server = quiet("run", "--rm", "--entrypoint", "sh", serverImage, "-c", "test ! -e dist/ai-runner.js && test ! -e node_modules/@anthropic-ai/claude-agent-sdk");
    ok(server.status === 0, "the server image carries none of the runner");
  }
  console.log("runner-image-check: all good");
} catch (e) {
  for (const c of [n.runner, n.git, n.claude]) console.error(`--- docker logs ${c}\n${quiet("logs", "--tail", "40", c).stdout}${quiet("logs", "--tail", "40", c).stderr}`);
  throw e;
} finally {
  cleanup();
}
