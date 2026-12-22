// The pure parts of scripts/prod-init.mjs (a new cluster's files, deploy/cluster.yml): the arguments,
// the text of the three env files, what is wrong with files already there, the commands that start
// the stack. No Docker and no disk here: api/prodInit.test.ts checks them.
import { posix } from "node:path";
import { parseDotEnv } from "../docker-cluster-plan.mjs";

/** The compose project of deploy/cluster.yml. */
export const PROJECT = "inkledger";

/** A path that is the same to compose, to a shell that sources the file and to docker --env-file. */
const SAFE_PATH = /^\/[A-Za-z0-9._/@+-]*$/;
export const safePath = (path) => SAFE_PATH.test(path);

const VALUE_FLAGS = /** @type {const} */ ({
  "--name": "name",
  "--bind-ip": "bindIp",
  "--http-port": "httpPort",
  "--https-port": "httpsPort",
  "--canary-port": "canaryPort",
  "--db-port": "dbPort",
  "--replicas": "replicas",
  "--cert-dir": "certDir",
  "--backup-dir": "backupDir",
});

/** A mistake in the arguments: nothing was read or written. */
export class UsageError extends Error {}

/** A host name as nginx's server_name and a certificate take it: no scheme, port or IP address. */
function hostName(raw) {
  const name = raw.toLowerCase();
  const labels = name.split(".");
  const ok = name.length <= 253 && labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && !/^\d+$/.test(labels[labels.length - 1]);
  if (!ok) throw new UsageError(`--name must be a host name such as inkledger.example.com (no https://, port or IP address), not "${raw}"`);
  return name;
}

function wholeNumber(flag, raw, min, max) {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new UsageError(`${flag} must be a whole number from ${min} to ${max}, not "${raw}"`);
  return n;
}

/**
 * @param {string[]} argv
 * @param {{ home: string, cwd: string }} at what ~ and a relative path start from
 */
export function parseInitArgs(argv, at) {
  const raw = { bindIp: "0.0.0.0", httpPort: "80", httpsPort: "443", canaryPort: "8443", dbPort: "54330", replicas: "2", certDir: "/etc/inkledger/tls", backupDir: "~/Backups/inkledger" };
  let dry = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      dry = true;
      continue;
    }
    const key = Object.hasOwn(VALUE_FLAGS, a) ? VALUE_FLAGS[a] : undefined;
    if (!key) throw new UsageError(`unknown argument ${a}`);
    const v = argv[++i];
    if (!v || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
    raw[key] = v;
  }
  if (!raw.name) throw new UsageError("--name is required: the host name people open, such as inkledger.example.com");
  if (!/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?!$)|$)){4}$/.test(raw.bindIp)) throw new UsageError(`--bind-ip must be an IPv4 address, not "${raw.bindIp}"`);
  const path = (flag, p) => {
    const full = posix.resolve(at.cwd, p.replace(/^~(?=\/|$)/, () => at.home));
    if (!safePath(full)) throw new UsageError(`${flag}: only letters, digits and . _ - @ + / in a path, not "${full}"`);
    return full;
  };
  const o = {
    name: hostName(raw.name),
    bindIp: raw.bindIp,
    httpPort: wholeNumber("--http-port", raw.httpPort, 1, 65535),
    httpsPort: wholeNumber("--https-port", raw.httpsPort, 1, 65535),
    canaryPort: wholeNumber("--canary-port", raw.canaryPort, 1, 65535),
    dbPort: wholeNumber("--db-port", raw.dbPort, 1, 65535),
    // 5 connections a process (PG_POOL_MAX), two colours during a switch: well under Postgres' 100.
    replicas: wholeNumber("--replicas", raw.replicas, 1, 8),
    certDir: path("--cert-dir", raw.certDir),
    backupDir: path("--backup-dir", raw.backupDir),
    dry,
  };
  if (new Set([o.httpPort, o.httpsPort, o.canaryPort, o.dbPort]).size !== 4) throw new UsageError("the four ports must differ");
  return o;
}

/** The address people open: the port only when it isn't HTTPS' own. */
export const origin = (name, port) => `https://${name}${port === 443 ? "" : `:${port}`}`;

/**
 * New secrets, in hex: safe inside DATABASE_URL and without quotes.
 * @param {(bytes: number) => { toString(encoding: "hex"): string }} random
 */
export const makeSecrets = (random) => ({
  POSTGRES_PASSWORD: random(16).toString("hex"),
  SESSION_SECRET: random(32).toString("hex"),
  CREDENTIALS_KEY: random(32).toString("hex"),
  BACKUP_KEY: random(32).toString("hex"),
});

const allowedHosts = (o) => [o.name, "localhost", "127.0.0.1", "inkledger-worker"];

/** .env.prod. No quotes and no comment after a value: docker run --env-file would keep them in it. */
export const envProdText = (o, s) => `# Production secrets and settings of this server, made by scripts/prod-init.mjs. Every other variable: .env.example.
# Keep a copy somewhere safe, apart from the backups: a new file does not open what this one sealed.

# Postgres reads the password only when its volume is new: changing it here later locks the app out.
POSTGRES_PASSWORD=${s.POSTGRES_PASSWORD}
DATABASE_URL=postgres://inkledger:${s.POSTGRES_PASSWORD}@db:5432/inkledger
SESSION_SECRET=${s.SESSION_SECRET}
# Seals the trackers' credentials. To change it: docs/it/runbook-rotation.md
CREDENTIALS_KEY=${s.CREDENTIALS_KEY}
# Encrypts off-site backup copies (S3): without it they don't open
BACKUP_KEY=${s.BACKUP_KEY}

PUBLIC_URL=${origin(o.name, o.httpsPort)}
# The server's name, each container's own health check, the AI runner's callback
ALLOWED_HOSTS=${allowedHosts(o).join(",")}
`;

/** deploy/.env's variables: what compose and docker-update.mjs need to agree on. */
export const deployVars = (o, envFile) => ({
  INKLEDGER_ENV_FILE: envFile,
  INKLEDGER_SERVER_NAME: o.name,
  INKLEDGER_BIND_IP: o.bindIp,
  INKLEDGER_HTTP_PORT: String(o.httpPort),
  INKLEDGER_HTTPS_PORT: String(o.httpsPort),
  INKLEDGER_CANARY_PORT: String(o.canaryPort),
  INKLEDGER_DB_PORT: String(o.dbPort),
  WEB_REPLICAS: String(o.replicas),
  INKLEDGER_CERT_DIR: o.certDir,
  INKLEDGER_BACKUP_DIR: o.backupDir,
});

export const deployEnvText = (o, envFile) => `# This host's settings for deploy/cluster.yml, made by scripts/prod-init.mjs. No secrets here.
# Load it in every new shell before docker compose or scripts/docker-update.mjs:
#   set -a; . deploy/.env; set +a
${Object.entries(deployVars(o, envFile)).map(([k, v]) => `${k}=${v}\n`).join("")}`;

/** .env.canary: the canary's sign-in redirects are built from its own address. */
export const canaryEnvText = (o) => `# The canary's own address (deploy/cluster.yml), over .env.prod's. Made by scripts/prod-init.mjs.
PUBLIC_URL=${origin(o.name, o.canaryPort)}
`;

/**
 * What is wrong in .env.prod, never quoting a secret.
 * @returns {{ problems: string[], notes: string[] }}
 */
export function envProdProblems(text, o) {
  const env = parseDotEnv(text);
  const problems = [];
  const notes = [];
  for (const k of ["POSTGRES_PASSWORD", "DATABASE_URL", "SESSION_SECRET", "CREDENTIALS_KEY"]) if (!env[k]) problems.push(`.env.prod does not set ${k}`);
  const quoted = text.split(/\r?\n/).map((l) => /^\s*(\w+)\s*=\s*["']/.exec(l)?.[1]).filter(Boolean);
  if (quoted.length) problems.push(`.env.prod has quotes around ${quoted.join(", ")}: remove them (docker run --env-file keeps them in the value)`);
  if (env.DATABASE_URL && env.POSTGRES_PASSWORD) {
    let same = false;
    try {
      const u = new URL(env.DATABASE_URL);
      same = /^postgres(ql)?:$/.test(u.protocol) && u.host === "db:5432" && u.username === "inkledger" && u.pathname === "/inkledger" && decodeURIComponent(u.password) === env.POSTGRES_PASSWORD;
    } catch {
      // not a URL: reported below
    }
    if (!same) problems.push("DATABASE_URL in .env.prod must be postgres://inkledger:<POSTGRES_PASSWORD>@db:5432/inkledger, with the same password");
  }
  const url = origin(o.name, o.httpsPort);
  if ((env.PUBLIC_URL ?? "").replace(/\/+$/, "") !== url) problems.push(`PUBLIC_URL in .env.prod must be ${url}`);
  const hosts = (env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase());
  const missing = allowedHosts(o).filter((h) => !hosts.includes(h));
  if (missing.length) problems.push(`ALLOWED_HOSTS in .env.prod lacks ${missing.join(", ")}`);
  if (env.TLS_DIR) problems.push(".env.prod sets TLS_DIR: remove it, nginx ends TLS in the cluster");
  if (!env.BACKUP_KEY) notes.push(".env.prod sets no BACKUP_KEY: off-site S3 copies stay refused");
  return { problems, notes };
}

/** deploy/.env against what was asked for on the command line. */
export function deployEnvProblems(text, o, envFile) {
  const env = parseDotEnv(text);
  return Object.entries(deployVars(o, envFile))
    .filter(([k, v]) => env[k] !== v)
    .map(([k, v]) => `deploy/.env has ${k}=${env[k] ?? ""}, asked for ${v}: change the file or the option`);
}

export function canaryEnvProblems(text, o) {
  const url = origin(o.name, o.canaryPort);
  return (parseDotEnv(text).PUBLIC_URL ?? "").replace(/\/+$/, "") === url ? [] : [`PUBLIC_URL in .env.canary must be ${url}`];
}

/** Variables compose and docker-update.mjs read from the shell first: a leftover would win over deploy/.env. */
export function shellProblems(shell, o, envFile) {
  const wanted = { ...deployVars(o, envFile), INKLEDGER_PROJECT: PROJECT, INKLEDGER_COMPOSE_FILE: "", INKLEDGER_CANARY_ENV_FILE: "" };
  return Object.entries(wanted)
    .filter(([k, v]) => shell[k] && shell[k] !== v)
    .map(([k]) => `${k} is set to something else in this shell and would win over deploy/.env: unset ${k}`);
}

/** Whether a user (by uid and gid) may write in a folder, by its mode. */
export function mayWrite(s, uid, gid) {
  if (uid === 0) return true;
  if (s.uid === uid) return (s.mode & 0o300) === 0o300;
  if (s.gid === gid) return (s.mode & 0o030) === 0o030;
  return (s.mode & 0o003) === 0o003;
}

/**
 * What of the project is on this host already: volumes ("name<tab>project label") and containers
 * ("name<tab>project label"). install.sh and deploy/staging.yml use the same project.
 */
export function existingStack(volumes, containers) {
  const rows = (text) => text.split("\n").filter(Boolean).map((l) => l.split("\t"));
  return {
    volumes: rows(volumes).filter(([n, p]) => p === PROJECT || n.startsWith(`${PROJECT}_`)).map(([n]) => n),
    containers: rows(containers).filter(([n, p]) => p === PROJECT || n === PROJECT || n === `${PROJECT}-db`).map(([n]) => n),
  };
}

/**
 * The first start, by hand. nginx starts with the database, before anything is migrated: a taken
 * port or a certificate it refuses shows at once.
 * @param {{ root: string, release: string | null }} at the checkout; its release tag, null between releases
 */
export function startCommands({ root, release }) {
  const compose = `docker compose -p ${PROJECT} -f deploy/cluster.yml`;
  return [
    `cd ${root}`,
    "set -a; . deploy/.env; set +a",
    `${compose} up -d --wait db nginx`,
    `${compose} exec -T nginx nginx -t -c /etc/nginx/inkledger/inkledger.conf`,
    `${release ? `INKLEDGER_RELEASE_IMAGE=ghcr.io/inkledger/inkledger:${release} ` : ""}node scripts/docker-update.mjs --cluster`,
    `${compose} exec -T inkledger-worker cat /app/data/initial-admin-password`,
  ];
}
