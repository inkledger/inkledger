#!/usr/bin/env node
// node scripts/runner-image-check.mjs <runner image> [<server image>]: the AI runner's image as it runs
// (CI's docker job and pnpm ci:local). No dependency but docker: a git host over ssh (an Alpine sshd
// with a repository and a deploy key made here) and the runner. Checked: its tools are there, no server
// secret in its environment, /health only with its token, the host's keys as the host shows them, Try
// access (works; another host key → hostKey; another deploy key → repoAuth), and a copy end to end:
// the repository cloned over ssh and read, the paths denied left out of the answer. With a server
// image: it carries none of the runner. Last, the archive people read history from holds with the
// image's own git what archive.test.ts asks of this machine's (api/code/runner/archiveProof.ts).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [image, serverImage] = process.argv.slice(2);
if (!image) throw new Error("usage: node scripts/runner-image-check.mjs <runner image> [<server image>]");
const id = randomBytes(3).toString("hex");
const n = { net: `ikl-rc-${id}`, git: `ikl-rc-git-${id}`, runner: `ikl-rc-runner-${id}` };
const TOKEN = randomBytes(24).toString("hex");

const docker = (...a) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** The protocol this checkout's runner speaks (api/code/runner/protocol.ts). */
const PROTOCOL = Number(/export const RUNNER_PROTOCOL = (\d+);/.exec(readFileSync(new URL("../api/code/runner/protocol.ts", import.meta.url), "utf8"))?.[1]);
/** And the version of its read rules (api/code/tools.ts rulesIdOf). */
const RULES = Number(/const RULES = (\d+);/.exec(readFileSync(new URL("../api/code/tools.ts", import.meta.url), "utf8"))?.[1]);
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
    const sizes = ["AI_REPOS_MAX_GB", "AI_REPO_MAX_GB", "AI_REPOS_RESERVE_GB"];
    ok(Object.keys(runner.environment ?? {}).every((k) => sizes.includes(k)), `${file}: no other variable given to the runner`, JSON.stringify(runner.environment));
    ok(!runner.ports?.length, `${file}: no port of the runner on the host`);
    ok(Object.keys(runner.networks ?? {}).join() === "ai" && !Object.keys(cfg.services.db.networks ?? {}).includes("ai") && Object.keys(cfg.services.inkledger.networks ?? {}).includes("ai"), `${file}: the runner on its own network, with the app and without the database`);
    ok(runner.profiles?.includes("ai") && runner.volumes?.some((v) => v.target === "/app/ai-repos" && v.source === "inkledger-ai-repos"), `${file}: behind the "ai" profile, its copies in a volume of their own`);
  }
}

const cleanup = () => {
  quiet("rm", "-f", n.git, n.runner);
  quiet("network", "rm", n.net);
};

try {
  composeChecks();
  cleanup();
  docker("network", "create", n.net);
  const deploy = keypair();
  const other = keypair();
  docker("run", "-d", "--name", n.git, "--network", n.net, "-e", `DEPLOY_PUB=${deploy.pub}`, "alpine:3", "sh", "-c", GIT_HOST);
  // No room kept free: the check is of the image, not of this machine's disk (the default keeps 10 GB, and a
  // build machine may have less left). What happens under it: api/code/runner/library.test.ts.
  docker("run", "-d", "--name", n.runner, "--network", n.net, "-p", "127.0.0.1::47830", "-e", `AI_RUNNER_TOKEN=${TOKEN}`, "-e", "AI_REPOS_RESERVE_GB=0", image);
  const port = docker("port", n.runner, "47830").split("\n")[0].split(":").pop();
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const post = (path, body) => fetch(base + path, { method: "POST", headers: auth, body: JSON.stringify(body) });

  await until("the runner answering", async () => (await fetch(base + "/health", { headers: auth })).ok);
  await until("the git host ready", async () => quiet("exec", n.git, "test", "-f", "/ready").status === 0);

  const tools = quiet("exec", n.runner, "sh", "-c", "for t in git ssh ssh-keyscan ssh-keygen rg; do command -v $t >/dev/null || echo missing $t; done");
  ok(tools.status === 0 && tools.stdout.trim() === "", "git, ssh, ssh-keyscan and ripgrep in the image", tools.stdout);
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

  // A copy of the repository, as the server asks for one, then a reading of it.
  const deny = ["secrets/**"];
  const synced = await post("/code/sync", { keep: [{ id: 1, url: repo.url, deny }], repos: [{ ...repo, id: 1, deny, print: "check" }], now: [1] });
  ok(synced.ok, "a copy of the repository asked for", String(synced.status));
  const copy = await until("the copy", async () => (await (await fetch(base + "/code/state", { headers: auth })).json()).repos.find((r) => r.id === 1 && (r.ready || r.error)));
  ok(copy.ready && !copy.error, "the repository cloned over ssh with the deploy key", JSON.stringify(copy));
  const rulesId = createHash("sha256").update(JSON.stringify([RULES, deny])).digest("hex").slice(0, 12);
  const reading = { reader: "check".repeat(4), sources: [{ key: copy.folder, folder: "shop", aliases: [], pinnedCommit: null, deny, rulesId }], every: false, tool: "grep", args: { pattern: "SENTINEL|app = 1", output_mode: "content" } };
  const read = await until("the reading", async () => {
    const answer = await (await post("/code/read", reading)).json();
    return answer.status === "pending" ? null : answer;
  });
  ok(read.status === "done" && read.text.includes("app = 1") && !read.text.includes("SENTINEL"), "read over the copy, the denied file left out", JSON.stringify(read));
  const left = docker("exec", n.runner, "sh", "-c", "ls -A /app/ai-repos/keys 2>/dev/null | grep -c . || true");
  ok(left.trim() === "0", "no key left on the disk");

  const proved = JSON.parse(docker("exec", n.runner, "node", "dist/ai-runner.js", "prove-archive", "/tmp/proof"));
  ok(proved.problems.length === 0 && proved.commands > 300, `nothing that may not be read comes out of the archive (${proved.git}, ${proved.commands} commands)`, proved.problems.join("\n"));

  if (serverImage) {
    const server = quiet("run", "--rm", "--entrypoint", "sh", serverImage, "-c", "test ! -e dist/ai-runner.js");
    ok(server.status === 0, "the server image carries none of the runner");
  }
  console.log("runner-image-check: all good");
} catch (e) {
  for (const c of [n.runner, n.git]) console.error(`--- docker logs ${c}\n${quiet("logs", "--tail", "40", c).stdout}${quiet("logs", "--tail", "40", c).stderr}`);
  throw e;
} finally {
  cleanup();
}
