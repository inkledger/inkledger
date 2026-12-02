// Boots the production bundle (dist/boot.js) on a free port with a temp
// database and checks health, SSR, SPA/offline fallback, assets and headers.
// Run after `pnpm build`.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { freePort } from "./freePort.mjs";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Nobody else's (the Docker stacks'), so the checks run against this server.
const port = await freePort();
const dir = mkdtempSync(join(tmpdir(), "ikl-smoke-"));
const base = `http://127.0.0.1:${port}`;
const metricsToken = randomBytes(16).toString("hex");
mkdirSync(join(dir, "backups"));

const server = spawn(process.execPath, ["dist/boot.js"], {
  env: {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    DATABASE_URL: `pglite:${join(dir, "pg")}`,
    // The audit log's file copy (on in production): this run's own folder.
    AUDIT_DIR: join(dir, "audit"),
    SESSION_SECRET: randomBytes(32).toString("hex"),
    // Never write to a real tracker, and no background sync during the check.
    PROVIDERS_READ_ONLY: "1",
    // Never the real feedback inbox from a check.
    FEEDBACK_URL: "",
    STORE_URL: "off",
    WEATHER: "off",
    SYNC_INTERVAL_MIN: "0",
    BACKUP_DIR: join(dir, "backups"),
    READY_MIN_FREE_MB: "1",
    METRICS_TOKEN: metricsToken,
  },
  stdio: ["ignore", "pipe", "inherit"],
});
let out = "";
server.stdout.on("data", (d) => {
  out += d;
  process.stdout.write(d);
});

function check(cond, msg) {
  if (!cond) throw new Error(`smoke: ${msg}`);
  console.log(`ok - ${msg}`);
}

/**
 * The server says when it listens ("Server running", api/boot.ts): waited for, not a guessed window (a
 * loaded machine took past the old 10 s to migrate its fresh database). A server that exits, or says
 * nothing for two minutes, fails the check.
 */
function listening() {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      server.stdout.off("data", onData);
      server.off("exit", onExit);
      fn(v);
    };
    const onData = () => /Server running/.test(out) && done(resolve);
    const onExit = (code) => done(reject, new Error(`smoke: server exited (${code}) before listening`));
    const timer = setTimeout(() => done(reject, new Error("smoke: server did not start within 2 minutes")), 120_000);
    server.stdout.on("data", onData);
    server.on("exit", onExit);
    onData();
  });
}

async function waitForHealth() {
  await listening();
  const r = await fetch(`${base}/api/health`);
  if (!r.ok) throw new Error(`smoke: /api/health answered ${r.status}`);
  return r;
}

try {
  const health = await waitForHealth();
  check((await health.json()).status === "ok", "/api/health reports ok");

  const login = await fetch(`${base}/login`, { headers: { accept: "text/html" } });
  const loginHtml = await login.text();
  check(login.ok && loginHtml.includes('id="inkledger-ssr-state"') && loginHtml.includes("<form"), "login is rendered on the server");
  check(login.headers.get("cache-control") === "private, no-store", "SSR HTML is private and never cached");
  const loginCsp = login.headers.get("content-security-policy") ?? "";
  check(loginCsp.split("sha256-").length >= 3 && !/script-src[^;]*unsafe-inline/.test(loginCsp), "SSR CSP hashes the final inline scripts");
  const offline = await fetch(`${base}/offline.html`);
  check(offline.ok && (await offline.text()).includes('<div id="root"></div>'), "offline shell is anonymous and client-rendered");

  const page = await fetch(`${base}/timesheet`, { headers: { accept: "text/html" } });
  check(page.ok && (await page.text()).includes('<div id="root">'), "SPA fallback serves index.html");
  check(page.headers.get("cache-control") === "no-cache", "index.html is not cached");
  check(page.headers.get("x-content-type-options") === "nosniff", "security headers present");
  const csp = page.headers.get("content-security-policy") ?? "";
  check(
    /script-src 'self' 'sha256-/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp) &&
      /connect-src 'self' ipc: http:\/\/ipc\.localhost/.test(csp),
    "CSP allows inline scripts by hash only",
  );

  // The code the page loads first (the entry chunk and the chunks it preloads: with a second
  // page in the build, outlook.html, their shared code is a chunk of its own), at most 5% over
  // its size after Wave 3 (880.8 KiB, 280.9 KiB gzip; docs/dev/measuring.md). Raising the
  // limit is a deliberate, explained edit.
  const indexHtml = readFileSync("dist/public/index.html", "utf8");
  const entry = /<script[^>]*type="module"[^>]*src="\/assets\/([^"]+)"/.exec(indexHtml)?.[1];
  const preloaded = [...indexHtml.matchAll(/<link rel="modulepreload"[^>]*href="\/assets\/([^"]+)"/g)].map((m) => m[1]);
  const entryBytes = entry ? Buffer.concat([entry, ...preloaded].map((f) => readFileSync(join("dist/public/assets", f)))) : Buffer.alloc(0);
  const kib = (n) => (n / 1024).toFixed(1);
  check(
    !!entry && entryBytes.length <= 925 * 1024 && gzipSync(entryBytes, { level: 9 }).length <= 295 * 1024,
    `first-load code within budget (${kib(entryBytes.length)} KiB, ${kib(gzipSync(entryBytes, { level: 9 }).length)} KiB gzip; at most 925 / 295)`,
  );

  const asset = readdirSync("dist/public/assets").find((f) => f.endsWith(".js"));
  const a = await fetch(`${base}/assets/${asset}`);
  check(a.ok && /immutable/.test(a.headers.get("cache-control") ?? ""), "hashed assets cached immutable");
  // Precompressed at build (scripts/precompress.mjs): the entry goes as brotli, or gzip, to
  // a client that takes it; the plain file to one that doesn't.
  const br = await fetch(`${base}/assets/${entry}`, { headers: { "accept-encoding": "br" } });
  const gz = await fetch(`${base}/assets/${entry}`, { headers: { "accept-encoding": "gzip" } });
  const plain = await fetch(`${base}/assets/${entry}`, { headers: { "accept-encoding": "identity" } });
  check(
    br.headers.get("content-encoding") === "br" && gz.headers.get("content-encoding") === "gzip" && !plain.headers.get("content-encoding") &&
      /accept-encoding/i.test(br.headers.get("vary") ?? "") && /immutable/.test(br.headers.get("cache-control") ?? ""),
    "assets served precompressed (br, gzip) by Accept-Encoding, still immutable",
  );

  const moduleFile = await fetch(`${base}/api/modules/x/${"0".repeat(32)}/index.js`);
  check(moduleFile.status === 401, "module code needs a session");

  // Readiness: every check of this server (the sync is off: skipped, not failed).
  const ready = await fetch(`${base}/api/ready`);
  const readyBody = await ready.json();
  check(ready.status === 200 && readyBody.status === "ok" && readyBody.checks.migrations.status === "ok" && readyBody.checks.scheduler.status === "skipped", "/api/ready reports ready");
  // Metrics only with the token, as Prometheus text labelled by route template.
  check((await fetch(`${base}/api/metrics`)).status === 401, "/api/metrics refuses a scrape without the token");
  const metrics = await fetch(`${base}/api/metrics`, { headers: { authorization: `Bearer ${metricsToken}` } });
  const metricsText = await metrics.text();
  check(metrics.ok && /^text\/plain/.test(metrics.headers.get("content-type") ?? "") && /inkledger_http_requests_total\{[^}]*route="\/api\/ready"/.test(metricsText), "/api/metrics serves Prometheus text with the token");

  const api404 = await fetch(`${base}/api/nope`);
  check(api404.status === 404, "unknown API route is 404 JSON");

  const csrf = await fetch(`${base}/api/trpc/auth.logout`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
  });
  check(csrf.status === 403, "cross-origin POST rejected");

  // fetch() won't override Host: use node:http to mimic a rebound DNS name.
  const rebound = await new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: "/api/health", headers: { host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  check(rebound === 421, "foreign Host header rejected");

  // The page names its build; an app of another build is told to reload (T9).
  const html = await (await fetch(`${base}/`, { headers: { accept: "text/html" } })).text();
  const build = /<meta name="app-build" content="([^"]+)"/.exec(html)?.[1];
  check(!!build, "the page names its build");
  const stale = await fetch(`${base}/api/trpc/auth.remembered`, { headers: { "x-app-build": "older-build" } });
  check(stale.status === 409 && (await stale.text()).includes("APP_BUILD_CHANGED"), "an app of another build is told to reload");
  const same = await fetch(`${base}/api/trpc/auth.remembered`, { headers: { "x-app-build": build } });
  check(same.status !== 409, "the same build is served");

  // Webhooks are off until a connection turns them on.
  const hook = await fetch(`${base}/api/hooks/1/${"0".repeat(32)}`, { method: "POST", body: "{}" });
  check(hook.status === 404, "webhooks answer nothing while off");

  // The registry held to the contract at start (a broken adapter stops the server); it writes to no tracker.
  check(/Read-only/.test(out), "the server says it writes to no tracker");
} finally {
  // Gone before its database folder goes; one that doesn't stop is killed.
  const exited = new Promise((r) => server.once("exit", r));
  server.kill("SIGTERM");
  let timer;
  const gone = await Promise.race([exited.then(() => true), new Promise((r) => (timer = setTimeout(r, 5000, false)))]);
  clearTimeout(timer);
  if (!gone && server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
