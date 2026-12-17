// Loads .env, then pins TZ before anything creates a Date.
import "./tz";
import path from "node:path";

const DEV_SECRET = "ikl-dev-secret-change-me";
const isProduction = process.env.NODE_ENV === "production";
const serveBuild = !isProduction && process.env.SERVE_BUILD === "1";

/**
 * The secret keys derive from (credentials, share links). The public dev one
 * only for the Vite dev server: the built app served elsewhere (production,
 * SERVE_BUILD: `pnpm dev:build`, `pnpm dev:https` on the local network) would
 * otherwise sign links anyone can forge.
 */
export function sessionSecretFrom(secret: string | undefined, strict: boolean): string {
  if (secret && secret !== DEV_SECRET && secret !== "change-me-with-a-random-string") {
    return secret;
  }
  if (strict) {
    throw new Error(
      "SESSION_SECRET must be set to a random value to serve the built app (e.g. `openssl rand -hex 32` in .env). " +
        "Tracker credentials saved under the old dev secret open again with CREDENTIALS_KEY_OLD=ikl-dev-secret-change-me for one start.",
    );
  }
  return DEV_SECRET;
}

/** Positive finite number from the environment, else `fallback`. */
export function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

/**
 * What this process does in a deployment (INKLEDGER_ROLE, docs/self-hosting.md "Behind nginx"):
 * "all" (one process does everything, the default), "web" (answers requests only), "worker" (the
 * one process running background jobs and the AI runner's callback), "canary" (answers requests on
 * the production database with a newer build: never owns it, never runs background jobs).
 */
export const SERVER_ROLES = ["all", "web", "worker", "canary"] as const;
export type ServerRole = (typeof SERVER_ROLES)[number];

/** INKLEDGER_ROLE read strictly: a value not in the list stops the start rather than guessing a role. */
export function parseRole(raw: string | undefined): ServerRole {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return "all";
  const role = SERVER_ROLES.find((r) => r === v);
  if (!role) throw new Error(`INKLEDGER_ROLE must be one of ${SERVER_ROLES.join(", ")}, not "${raw}"`);
  return role;
}

/** Whether the role runs the background jobs (sync, purges, backups, issue planning). */
export const roleRunsBackground = (role: ServerRole): boolean => role === "all" || role === "worker";

const role = parseRole(process.env.INKLEDGER_ROLE);

/** Lower-cased host names (no port); empty list = any host. */
export function parseAllowedHosts(raw: string | undefined, production: boolean): string[] {
  if (raw === undefined || raw.trim() === "") return production ? LOOPBACK_HOSTS : [];
  if (raw.trim() === "*") return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** The inkledger OAuth App on GitHub (public: device flow needs no secret). */
const GITHUB_CLIENT_ID = "Ov23liv6ivYsJX6Cqoh8";
const DEFAULT_STORE_URL = "https://inkledger-store.lorenzomusche.workers.dev";
/** inkledger's feedback inbox (the private repo inkledger/feedback's Worker): protocol in docs/self-hosting.md. */
const DEFAULT_FEEDBACK_URL = "https://inkledger-feedback.lorenzomusche.workers.dev";

/** An http(s) origin without trailing slash, or null for "off" / unusable values. */
export function storeUrl(raw: string): string | null {
  const v = raw.trim();
  if (!v || v === "off") return null;
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) ? u.toString().replace(/\/$/, "") : null;
  } catch {
    return null;
  }
}

/**
 * The canonical external address (PUBLIC_URL): the one users and identity
 * providers reach the server at, never read from a request's Host header.
 * Unset: null. Set, it must be a plain http(s) URL (no user, query or
 * fragment); anything else stops the start rather than being guessed.
 * Returned without a trailing slash.
 */
export function publicUrl(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`PUBLIC_URL must be an absolute http(s) URL, e.g. https://time.example.com (got "${v}")`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`PUBLIC_URL must use https:// or http:// (got "${u.protocol}")`);
  if (u.username || u.password) throw new Error("PUBLIC_URL must not contain a user name or password");
  if (u.search || u.hash || v.includes("?") || v.includes("#")) throw new Error("PUBLIC_URL must not contain a query or a fragment");
  return u.toString().replace(/\/+$/, "");
}

/** An http(s) address without trailing slash, or null for unset, "off" or unusable values. */
const serviceUrl = (raw: string | undefined): string | null => storeUrl(raw ?? "");
const yes = (raw: string | undefined) => ["1", "true", "yes"].includes((raw ?? "").trim().toLowerCase());

/**
 * The optional local services and their limits (docs/work/ideas/infra.md R-5.3):
 * nothing set reaches nothing outside; the defaults are the agreed ones.
 */
export function serviceEnv(e: Record<string, string | undefined>) {
  const ollamaModel = (e.OLLAMA_MODEL ?? "").trim() || "gemma3:4b";
  return {
    /** Ollama for idea suggestions; unset, the feature isn't offered */
    ollamaUrl: serviceUrl(e.OLLAMA_URL),
    ollamaModel,
    /** The Desk's chat model (one that can call tools reads the code itself); OLLAMA_MODEL when unset */
    ollamaChatModel: (e.OLLAMA_CHAT_MODEL ?? "").trim() || ollamaModel,
    /** Let OLLAMA_URL be a public address (otherwise loopback or private only) */
    ollamaAllowPublic: yes(e.OLLAMA_ALLOW_PUBLIC),
    /** The Claude API (Messages and Models): only a test's stand-in ever sets CLAUDE_API_URL; never from Settings, so a key goes nowhere else */
    claudeApiUrl: serviceUrl(e.CLAUDE_API_URL) ?? "https://api.anthropic.com",
    /** The AI runner (api/ai-runner.ts) for issue planning paid with an API key; unset, that way isn't offered */
    aiRunnerUrl: serviceUrl(e.AI_RUNNER_URL),
    /** The token the runner checks on every request (the same AI_RUNNER_TOKEN on both sides) */
    aiRunnerToken: (e.AI_RUNNER_TOKEN ?? "").trim() || null,
    /** Where the runner reaches this server for a run's database tools (unset: http://127.0.0.1:PORT, a runner on this machine) */
    aiRunnerCallbackUrl: serviceUrl(e.AI_RUNNER_CALLBACK_URL),
    /** The forecast sidecar (Timestral); unset, the forecast isn't offered */
    forecastUrl: serviceUrl(e.FORECAST_URL),
    forecastModel: (e.FORECAST_MODEL ?? "").trim() || "Timestral-28M",
    /** Bitcoin explorer (Esplora API) a licence's timestamp is checked against, on "Verify" only */
    otsExplorer: serviceUrl(e.OTS_EXPLORER) ?? "https://blockstream.info/api",
    /** Copies of pinned mails may be kept (each user still opts in); "off" turns them off for everyone */
    mailCopies: (e.MAIL_COPIES ?? "").trim().toLowerCase() !== "off",
    mailCopyMaxMb: positiveNumber(e.MAIL_COPY_MAX_MB, 30),
  };
}

export const env = {
  ...serviceEnv(process.env),
  /** A model that answers without Ollama (tests): "1" a fixed valid suggestion, "garbage" an invalid one */
  ollamaSimulator: (process.env.OLLAMA_SIMULATOR ?? "").trim() || null,
  /** A forecast without the sidecar (tests): seasonal naive, ±30% around it */
  forecastSimulator: (process.env.FORECAST_SIMULATOR ?? "").trim() === "1",
  isProduction,
  serveBuild,
  /** This process's role in a deployment (parseRole) */
  role,
  /** It runs the background jobs: "all" or "worker" */
  runsBackground: roleRunsBackground(role),
  /**
   * It owns the database it opens ("all" or "worker"): it migrates, runs the data migrations and
   * seals credentials again (unless a production server of another process marked the database),
   * and in production marks the database as its own. A canary only ever adds what the running
   * version can live with (api/queries/migrationCompat.ts); a web replica waits for the worker.
   */
  ownsDb: roleRunsBackground(role),
  /** The canonical external URL (PUBLIC_URL), for links and sign-in redirects; null when unset */
  publicUrl: publicUrl(process.env.PUBLIC_URL),
  /** An identity provider on this machine over plain http (SSO_ALLOW_LOCAL_IDP=1: tests' simulated one only) */
  ssoAllowLocalIdp: (process.env.SSO_ALLOW_LOCAL_IDP ?? "").trim() === "1",
  /** Issue planning's data sources may be on this machine or inkledger's database server (AI_DATA_ALLOW_LOCAL=1: the tests' Postgres only; never inkledger's own database) */
  aiDataAllowLocal: (process.env.AI_DATA_ALLOW_LOCAL ?? "").trim() === "1",
  /** HTTP port for the production server */
  port: Number(process.env.PORT || 3000),
  /** Folder with server.crt and server.key: set, the server also answers over HTTPS */
  tlsDir: process.env.TLS_DIR?.trim() || null,
  /** A certificate a proxy in front serves (CERT_WATCH_FILE, PEM, read-only): only watched for its end, never served */
  certWatchFile: process.env.CERT_WATCH_FILE?.trim() || null,
  /** HTTPS port, used only with TLS_DIR */
  httpsPort: Number(process.env.HTTPS_PORT || 3443),
  /** SQLite file path, or ":memory:" for tests */
  databaseUrl: process.env.DATABASE_URL || "postgres://inkledger:inkledger@127.0.0.1:54329/inkledger",
  /** Secret used to encrypt Jira API tokens at rest and sign nothing else */
  sessionSecret: sessionSecretFrom(process.env.SESSION_SECRET, isProduction || serveBuild),
  /**
   * The key tracker credentials are sealed with (64 hex chars, or any
   * passphrase); unset, it is derived from SESSION_SECRET. The _OLD one still
   * opens what it sealed, and the next start seals it again with the new one.
   */
  credentialsKey: process.env.CREDENTIALS_KEY?.trim() || null,
  credentialsKeyOld: process.env.CREDENTIALS_KEY_OLD?.trim() || null,
  /** Self-hosted tracker hosts accepted (REMOTE_ALLOWED_HOSTS; JIRA_ALLOWED_HOSTS still read); empty = any. Services on the internet are never limited by it. */
  remoteAllowedHosts: (process.env.REMOTE_ALLOWED_HOSTS ?? process.env.JIRA_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
  /** Minutes between background Jira syncs (0 disables) */
  syncIntervalMin: Math.max(0, Number(process.env.SYNC_INTERVAL_MIN ?? 5) || 0),
  /**
   * Refuse every call that may change something on a tracker (test servers on
   * a copied DB). PROVIDERS_READ_ONLY, or its older name JIRA_READ_ONLY.
   */
  readOnly: [process.env.PROVIDERS_READ_ONLY, process.env.JIRA_READ_ONLY].some((v) =>
    ["1", "true", "yes"].includes((v ?? "").trim().toLowerCase()),
  ),
  /**
   * Host names the server answers to (DNS-rebinding guard). ALLOWED_HOSTS
   * overrides; "*" disables. Production defaults to loopback only.
   */
  allowedHosts: parseAllowedHosts(process.env.ALLOWED_HOSTS, isProduction),
  /**
   * The same-origin check compares the browser's Origin with X-Forwarded-Host instead of Host
   * (TRUST_FORWARDED_HOST=1): only behind a proxy that sets it, as GitHub Codespaces does for the
   * demo image. Off by default.
   */
  trustForwardedHost: ["1", "true", "yes"].includes((process.env.TRUST_FORWARDED_HOST ?? "").trim().toLowerCase()),
  /** Published app builds for new devices (APK + manifest.json) */
  downloadsDir: process.env.DOWNLOADS_DIR || path.resolve("data/downloads"),
  /** Installed add-on modules (signed folders); /app/data/modules in Docker */
  modulesDir: process.env.MODULES_DIR || path.resolve("data/modules"),
  /** The audit log's file copy (JSONL, a file a day; restores always write theirs here); /app/data/audit in Docker */
  auditDir: process.env.AUDIT_DIR || path.resolve("data/audit"),
  /**
   * Every audit event also appended to that file (AUDIT_FILE_MIRROR=1/0): on by default in
   * production, where a restore rewinds the database and the file keeps what came before.
   */
  auditFileMirror: ["1", "true", "yes"].includes((process.env.AUDIT_FILE_MIRROR ?? (isProduction ? "1" : "0")).trim().toLowerCase()),
  /** This server's own Ed25519 key (WP-19: licences are activated per instance); made once, never in the database. */
  instanceKeyPath: process.env.INSTANCE_KEY_PATH || path.resolve("data/instance.key"),
  /**
   * The module store Worker (catalog, licence requests, checkout); "off"
   * disables Settings → Store. Off under the unit tests: they never reach it.
   */
  storeUrl: storeUrl(process.env.STORE_URL ?? (process.env.VITEST ? "off" : DEFAULT_STORE_URL)),
  /**
   * Where feedback shared with inkledger's developers goes (only once an admin turns sharing on,
   * and per feedback with its author's consent): unset, inkledger's own inbox; empty or "off",
   * sharing is disabled; any compatible inbox otherwise (docs/self-hosting.md). Off under the unit tests.
   */
  feedbackUrl: storeUrl(process.env.FEEDBACK_URL ?? (process.env.VITEST ? "off" : DEFAULT_FEEDBACK_URL)),
  /** Real weather for add-on modules (Open-Meteo, server-side). "off" turns it off. */
  weather: (process.env.WEATHER ?? (process.env.VITEST ? "off" : "on")).trim() !== "off",
  /**
   * Lets a non-production process apply migrations to a database a production
   * server has marked as its own (normally refused: dev uses its own database).
   */
  allowMigrateProductionDb: ["1", "true", "yes"].includes(
    (process.env.ALLOW_MIGRATE_PRODUCTION_DB ?? "").trim().toLowerCase(),
  ),
  /**
   * The first admin's password on a new server (INKLEDGER_ADMIN_PASSWORD): it must be
   * changed at the first sign-in either way. Unset, production makes a random one
   * (ensureAdmin), anything else uses "admin".
   */
  adminPassword: process.env.INKLEDGER_ADMIN_PASSWORD || null,
  /**
   * The GitHub OAuth App users sign in to GitHub with (device flow): the
   * inkledger app on the inkledger organisation. A client id is public, not
   * a secret; GITHUB_CLIENT_ID points a server at its own app instead.
   */
  githubClientId: (process.env.GITHUB_CLIENT_ID ?? "").trim() || GITHUB_CLIENT_ID,
  /**
   * The Microsoft Entra app users sign in to their mailbox with (device code,
   * Mail.Read): registered by whoever runs the server (docs/outlook.md). Unset,
   * the mailbox search is off; pasting, dropping and the add-in still work.
   */
  microsoftClientId: (process.env.MS_CLIENT_ID ?? "").trim() || null,
  /** The tenant to sign in on: its id or domain, or "organizations" (any work account). */
  microsoftTenant: (process.env.MS_TENANT ?? "").trim() || "organizations",
  /** Tests only: an in-memory Microsoft (api/mail/simulator.ts) instead of the real one. */
  mailSimulator: process.env.MAIL_SIMULATOR === "1",
  /** Session lifetime in days */
  sessionDays: positiveNumber(process.env.SESSION_DAYS, 30),
};
