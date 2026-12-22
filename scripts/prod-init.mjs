#!/usr/bin/env node
// Prepares a new server for the cluster behind nginx (deploy/cluster.yml): makes .env.prod with new
// secrets, deploy/.env and .env.canary, checks what the host lacks and prints the commands that
// start it (docs/self-hosting.md, "Behind nginx (cluster)"). It starts nothing.
//
//   node scripts/prod-init.mjs --name inkledger.example.com [--bind-ip 192.0.2.10]
//     [--http-port 80] [--https-port 443] [--canary-port 8443] [--db-port 54330] [--replicas 2]
//     [--cert-dir /etc/inkledger/tls] [--backup-dir ~/Backups/inkledger] [--dry-run]
//
// Run it again after fixing what it reports: a file already there is never rewritten. Where a stack
// exists it makes no file at all: new secrets would not open that stack's database.
// Node's own modules only: it runs before any pnpm install.
// Exit: 0 ready, 1 something to fix, 2 stopped before writing anything.
import { spawnSync } from "node:child_process";
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canaryEnvProblems,
  canaryEnvText,
  deployEnvProblems,
  deployEnvText,
  deployVars,
  envProdProblems,
  envProdText,
  existingStack,
  makeSecrets,
  mayWrite,
  parseInitArgs,
  PROJECT,
  safePath,
  shellProblems,
  startCommands,
  UsageError,
} from "./lib/prod-env.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const ENV_FILE = join(ROOT, ".env.prod");
const DEPLOY_ENV = join(ROOT, "deploy/.env");
const CANARY_ENV = join(ROOT, ".env.canary");
/** The user the app's image runs as (Dockerfile: USER node). */
const APP_ID = 1000;

const stop = (message) => {
  console.error(`✗ ${message}\n  Nothing written.`);
  process.exit(2);
};
const run = (cmd, args, env = process.env) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", env });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr || r.error?.message || "").trim() };
};
const codeOf = (e) => (e instanceof Error && "code" in e ? String(e.code) : String(e));

let o;
try {
  o = parseInitArgs(process.argv.slice(2), { home: homedir(), cwd: process.cwd() });
  if (!safePath(ROOT)) throw new UsageError(`this checkout's path has characters an env file can't carry (${ROOT}): move it`);
} catch (e) {
  if (e instanceof UsageError) stop(e.message);
  throw e;
}

// ── What is on this host. An answer Docker can't give is never "nothing there" ──
const engine = run("docker", ["version", "--format", "{{.Server.Version}}"]);
if (!engine.ok) stop(`Docker does not answer (${engine.err.split("\n")[0] || "no reason given"}): start it, or run this as a user in the docker group.`);
const label = `{{.Label "com.docker.compose.project"}}`;
const volumes = run("docker", ["volume", "ls", "--format", `{{.Name}}\t${label}`]);
const containers = run("docker", ["ps", "-a", "--format", `{{.Names}}\t${label}`]);
if (!volumes.ok || !containers.ok) stop(`Docker's volumes and containers can't be listed (${(volumes.err || containers.err).split("\n")[0]}).`);
const stack = existingStack(volumes.out, containers.out);
const stackNames = [...stack.containers, ...stack.volumes];

const files = [
  { path: ENV_FILE, name: ".env.prod", text: () => envProdText(o, makeSecrets(randomBytes)) },
  { path: DEPLOY_ENV, name: "deploy/.env", text: () => deployEnvText(o, ENV_FILE) },
  { path: CANARY_ENV, name: ".env.canary", text: () => canaryEnvText(o) },
];
const missing = files.filter((f) => !existsSync(f.path));
if (stackNames.length && missing.length) {
  stop(
    [
      `This host already has an inkledger stack (${stackNames.join(", ")}) but not its ${missing.map((f) => f.name).join(", ")}.`,
      "  New secrets would not open its database. Use that stack's own env file (moving a server: docs/it/runbook-move.md).",
    ].join("\n"),
  );
}

// ── The files: whole or not at all, never over one already there ──
function writeNew(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // A link, not a rename: it refuses a file that appeared meanwhile.
    linkSync(tmp, path);
  } finally {
    unlinkSync(tmp);
  }
}
for (const f of files) {
  if (!missing.includes(f)) console.log(`= ${f.name} is already here: left as it is`);
  else if (o.dry) console.log(`+ ${f.name} would be made`);
  else {
    writeNew(f.path, f.text());
    console.log(`+ ${f.name} made`);
  }
}
if (!existsSync(o.backupDir)) {
  if (o.dry) console.log(`+ ${o.backupDir} would be made`);
  else {
    try {
      mkdirSync(o.backupDir, { recursive: true, mode: 0o700 });
      console.log(`+ ${o.backupDir} made`);
    } catch (e) {
      // Reported with the rest below.
      console.log(`! ${o.backupDir} could not be made (${codeOf(e)})`);
    }
  }
}

// ── The checks: read only ──
const problems = [];
const notes = [];

if (Number(process.versions.node.split(".")[0]) < 24) problems.push(`Node ${process.versions.node} is too old: install 24 or later`);
if (Number(engine.out.split(".")[0]) < 25) problems.push(`Docker Engine ${engine.out} is too old: install 25 or later (the health checks' start_interval)`);
const head = run("git", ["rev-parse", "HEAD"]);
if (!head.ok) problems.push("this folder is not a git clone with a commit: docker-update.mjs names the images after it (git clone, then git checkout vX.Y.Z)");

/** A file's text, or null with the reason among the problems. */
function read(f) {
  try {
    if (statSync(f.path).mode & 0o077) problems.push(`${f.name} is open to other users: chmod 600 ${f.path}`);
    return readFileSync(f.path, "utf8");
  } catch (e) {
    problems.push(`${f.name} can't be read (${codeOf(e)})`);
    return null;
  }
}
const present = files.filter((f) => existsSync(f.path));
for (const f of present) {
  const text = read(f);
  if (text === null) continue;
  if (f.path === ENV_FILE) {
    const r = envProdProblems(text, o);
    problems.push(...r.problems);
    notes.push(...r.notes);
  } else problems.push(...(f.path === DEPLOY_ENV ? deployEnvProblems(text, o, ENV_FILE) : canaryEnvProblems(text, o)));
}
problems.push(...shellProblems(process.env, o, ENV_FILE));

// Compose's own reading of the stack, with this run's values whatever the shell has.
if (existsSync(ENV_FILE)) {
  const config = run("docker", ["compose", "-p", PROJECT, "-f", "deploy/cluster.yml", ...["blue", "green", "canary"].flatMap((p) => ["--profile", p]), "config", "--quiet"], { ...process.env, ...deployVars(o, ENV_FILE), INKLEDGER_CANARY_ENV_FILE: CANARY_ENV });
  // Its message may quote a line of an env file: only said that it failed, and how to see why.
  if (!config.ok) problems.push("docker compose refuses deploy/cluster.yml (Compose v2.24 or later is needed): see docker compose -p inkledger -f deploy/cluster.yml config --quiet");
}

checkCertificate();
function checkCertificate() {
  const texts = {};
  for (const [name, mode] of [["server.crt", "readable by everyone (chmod 644): the worker watches its end"], ["server.key", "readable by root only (chmod 600)"]]) {
    const path = join(o.certDir, name);
    try {
      const open = (statSync(path).mode & 0o004) !== 0;
      if (open !== (name === "server.crt")) problems.push(`${path} must be ${mode}`);
      texts[name] = readFileSync(path);
    } catch (e) {
      if (codeOf(e) === "ENOENT") problems.push(`${path} is missing${name === "server.crt" ? " (the certificate, then its intermediates)" : " (the certificate's private key, without a passphrase)"}`);
      else notes.push(`${path} can't be read by this user (${codeOf(e)}): not checked, nginx reads it as root`);
    }
  }
  if (!texts["server.crt"]) return;
  let cert;
  try {
    cert = new X509Certificate(texts["server.crt"]);
  } catch {
    problems.push(`${o.certDir}/server.crt is not a PEM certificate`);
    return;
  }
  if (!cert.checkHost(o.name)) problems.push(`${o.certDir}/server.crt is not for ${o.name}`);
  const days = (Date.parse(cert.validTo) - Date.now()) / 86_400_000;
  if (days <= 0) problems.push(`${o.certDir}/server.crt ended on ${cert.validTo}`);
  else if (days < 30) notes.push(`${o.certDir}/server.crt ends on ${cert.validTo}`);
  if (!texts["server.key"]) return;
  try {
    if (!cert.checkPrivateKey(createPrivateKey(texts["server.key"]))) problems.push(`${o.certDir}/server.key is not server.crt's key`);
  } catch {
    problems.push(`${o.certDir}/server.key can't be used: a PEM key without a passphrase is needed`);
  }
}

if (process.platform === "linux") {
  for (const path of ["/etc/timezone", "/etc/localtime"]) {
    if (!existsSync(path) || !statSync(path).isFile()) problems.push(`${path} is missing: the containers mount it${path === "/etc/timezone" ? " (echo Area/City | sudo tee /etc/timezone)" : " (sudo timedatectl set-timezone Area/City)"}`);
  }
}

// The dumps are made by this user, the scheduled backups by the app's.
if (existsSync(o.backupDir)) {
  try {
    accessSync(o.backupDir, constants.W_OK | constants.X_OK);
  } catch {
    problems.push(`${o.backupDir} is not writable by this user`);
  }
  if (process.platform === "linux" && !mayWrite(statSync(o.backupDir), APP_ID, APP_ID)) {
    problems.push(`${o.backupDir} is not writable by the containers (uid ${APP_ID}): sudo chgrp ${APP_ID} ${o.backupDir} && sudo chmod 770 ${o.backupDir}`);
  }
} else if (!o.dry) problems.push(`${o.backupDir} does not exist: make it, writable by this user`);

if (o.bindIp === "0.0.0.0") notes.push("nginx will listen on every address of this host: --bind-ip limits it to one");
else if (!Object.values(networkInterfaces()).flat().some((i) => i?.address === o.bindIp)) problems.push(`${o.bindIp} is not an address of this host`);
// A stack that runs holds its own ports.
if (stack.containers.length === 0) await checkPorts();

async function checkPorts() {
  const wanted = [["127.0.0.1", o.dbPort, "--db-port"], [o.bindIp, o.httpPort, "--http-port"], [o.bindIp, o.httpsPort, "--https-port"], [o.bindIp, o.canaryPort, "--canary-port"]];
  for (const [host, port, flag] of wanted) {
    /** @type {string | null} */
    const code = await new Promise((done) => {
      const server = createServer();
      server.once("error", (e) => done(codeOf(e)));
      server.listen({ host, port, exclusive: true }, () => server.close(() => done(null)));
    });
    if (code === "EADDRINUSE") problems.push(`port ${port} is taken on ${host}: free it, or choose another with ${flag}`);
    // An address this host lacks is reported above.
    else if (code && code !== "EADDRNOTAVAIL") notes.push(`port ${port} could not be tried by this user (${code})`);
  }
}

// ── The outcome ──
console.log("");
for (const n of notes) console.log(`! ${n}`);
for (const p of problems) console.error(`✗ ${p}`);
if (problems.length) {
  console.error(`\n${problems.length} thing(s) to fix, then run this again${o.dry ? "" : " (the files made stay as they are)"}.`);
  process.exit(1);
}
if (o.dry) {
  console.log("✓ Nothing to fix. Dry run: nothing written.");
  process.exit(0);
}
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const tags = run("git", ["tag", "--points-at", "HEAD"]).out.split("\n");
const release = tags.includes(`v${pkg.version}`) ? `v${pkg.version}` : null;
console.log(`✓ Ready. ${stack.containers.length ? "A stack is already here; the first start was:" : "Start it with:"}\n`);
for (const c of startCommands({ root: ROOT, release })) console.log(`  ${c}`);
console.log(
  [
    "",
    release ? "" : "This checkout is not a release: the image is built here. To run a published one, git checkout vX.Y.Z and run this again.",
    "On the empty database the update says \"migrations-compat failed\" and makes a full stop: expected, this once.",
    "A step that fails: fix the cause and run that step again. Never remove the volumes or make new secrets.",
    `The last command shows the first password of "admin" (changed at the first sign-in).`,
    `Keep a copy of ${ENV_FILE} somewhere safe, apart from the backups.`,
  ].filter((l, i) => i === 0 || l).join("\n"),
);
