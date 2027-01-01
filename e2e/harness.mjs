// E2E harness: the production bundle (dist/) on a temporary DB with a seeded
// user, session and issues. Jira is read-only and never synced: these tests
// never reach a real Jira. Run with `pnpm test:e2e` (builds first).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach } from "node:test";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import pg from "pg";
import { chromium, webkit } from "playwright-core";
import { chromiumPath } from "../scripts/chromium.mjs";
import { freePort } from "../scripts/freePort.mjs";

export const APP = new URL("..", import.meta.url).pathname;

/** The engine the pages run on: E2E_BROWSER=webkit is Playwright's WebKit (the macOS app's family), else Chromium. */
export const ENGINE = process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium";
/** The key that moves the focus through every control: WebKit's plain Tab skips buttons and links (as Safari does). */
export const TAB = ENGINE === "webkit" ? "Alt+Tab" : "Tab";
/** A console error the engine logs about the page's markup, not the app's (WebKit doesn't know interactive-widget). */
export const engineNoise = text => ENGINE === "webkit" && text === 'Viewport argument key "interactive-widget" not recognized and ignored.';

// The tests' own clock reads days as the server and the browser do (both Europe/Rome):
// "today", "yesterday" and midnight are the same day everywhere.
process.env.TZ = "Europe/Rome";

const SECRET = randomBytes(32).toString("hex");
function encrypt(plain, scope = null) {
  const key = createHash("sha256").update(SECRET).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (scope !== null) c.setAAD(Buffer.from(scope, "utf8"));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
/** A secret as the server under test seals one for `scope` (api/lib/crypto.ts sealFor): seeded, it opens there. */
export const sealedFor = (plain, scope) => `v1.${encrypt(plain, scope)}`;

pg.types.setTypeParser(20, v => Number(v));
pg.types.setTypeParser(1700, v => Number(v));

/**
 * The Postgres the tests make their databases on: $E2E_DATABASE_URL, else the one
 * in .env (`pnpm test:db`, deploy/dev.yml), else the dev database's server.
 */
export function adminUrl() {
  if (process.env.E2E_DATABASE_URL) return process.env.E2E_DATABASE_URL;
  const env = existsSync(join(APP, ".env")) ? readFileSync(join(APP, ".env"), "utf8") : "";
  const own = /^E2E_DATABASE_URL=(.+)$/m.exec(env);
  if (own) return own[1].trim();
  const m = /^DATABASE_URL=(.+)$/m.exec(env);
  if (!m) throw new Error("No Postgres for e2e: start `docker compose up -d db` and set DATABASE_URL in .env");
  return m[1].trim();
}

/**
 * What a failed test leaves to look at (CI uploads it): every page's screenshot and HTML,
 * the browser console, page errors, failed requests and the server log, in
 * e2e-artifacts/<file>--<test>/. Taken at stop() (the browser closes there), kept only
 * when the test failed. E2E_ARTIFACTS=0 skips it.
 */
export const ARTIFACTS = join(APP, "e2e-artifacts");
// Only in a test file's run: a script importing the harness (scripts/perf.mjs) gets no test hook or snapshots.
const testFile = process.argv.find(a => a.endsWith(".test.mjs"));
const keepArtifacts = process.env.E2E_ARTIFACTS !== "0" && !!testFile;
/** Snapshots of the apps stopped during the running test. */
let snapshots = [];
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(no, ms, new Error(`timed out after ${ms} ms`)).unref())]);
if (keepArtifacts)
  afterEach(t => {
    const taken = snapshots;
    snapshots = [];
    if (t.passed || taken.length === 0) return;
    const file = basename(testFile).replace(/\.test\.mjs$/, "");
    const slug = `${file}--${t.name}`.replace(/[^\w.-]+/g, "-").slice(0, 120);
    const dir = join(ARTIFACTS, slug);
    try {
      mkdirSync(dir, { recursive: true });
      taken.forEach((s, i) => {
        const at = taken.length > 1 ? `app${i + 1}-` : "";
        writeFileSync(join(dir, `${at}console.log`), s.console.join("\n") + "\n");
        writeFileSync(join(dir, `${at}server.log`), s.server);
        s.pages.forEach((p, j) => {
          if (p.png) writeFileSync(join(dir, `${at}page${j + 1}.png`), p.png);
          writeFileSync(join(dir, `${at}page${j + 1}.html`), `<!-- ${p.url} · ${p.since} -->\n${p.html}`);
        });
      });
      console.error(`e2e artifacts: ${dir}`);
    } catch (e) {
      console.error(`e2e artifacts not saved: ${e}`);
    }
  });

/** Raw SQL with "?" placeholders (as tests are written), rows back. */
function sqlHelper(client) {
  return async (text, ...params) => {
    let n = 0;
    return (await client.query(text.replace(/\?/g, () => `$${++n}`), params)).rows;
  };
}

/** Explicit ids (seeds) leave serial sequences behind: catch them up. */
async function syncSequences(client) {
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'id' AND column_default LIKE 'nextval%'`,
  );
  for (const { table_name: t } of rows) {
    await client.query(
      `SELECT setval(pg_get_serial_sequence('"${t}"', 'id'), coalesce((SELECT max(id) FROM "${t}"), 0) + 1, false)`,
    );
  }
}

/**
 * Play on an issue. With a hole of today still open the app asks first (from its start, or
 * from now): answered "from now", so a test does the same at any hour of the day. With
 * another timer running it asks to switch or run both: answered "Switch" (`mode`: "both"
 * runs it beside them).
 */
export async function startTimer(page, key, { mode = "switch" } = {}) {
  await page.getByRole("button", { name: `Start timer ${key}` }).first().click();
  await answerStart(page, key, { mode });
}

/**
 * A start of `key` already asked for (Play, Enter in the quick start): answers its question if it asks one
 * (as startTimer does), then waits until the timer runs, so the start is no longer under way.
 */
export async function answerStart(page, key, { mode = "switch" } = {}) {
  const ask = page.getByRole("alertdialog", { name: `Start ${key}` });
  const parallel = page.getByRole("alertdialog", { name: /^Running: / });
  const running = page.getByRole("button", { name: `Pause timer ${key}` }).first();
  const asked = ask.waitFor().then(() => "gap", () => null);
  const both = parallel.waitFor().then(() => "parallel", () => null);
  const started = running.waitFor().then(() => null, () => null);
  const which = await Promise.race([asked, both, started]);
  if (which === "gap") await ask.getByRole("button", { name: "From now" }).click();
  if (which === "parallel") await parallel.getByRole("button", { name: mode === "both" ? /^Run (both|all)$/ : "Switch" }).click();
  await running.waitFor();
}

/**
 * Starts the app and a browser page logged in as "mrossi". `seed(db)` adds
 * rows before the page opens (db.q(sql, ...params), may be async);
 * `viewport` overrides the 1400×900 default; `env` adds server variables
 * (e.g. ALLOWED_HOSTS); `userAgent` sets the browser's (a phone). `devBuild`
 * serves the production bundle through tsx; `viteDev` starts the real Vite dev
 * server. Each run has its own Postgres database, dropped at stop(). `serviceWorkers`: "block" by
 * default: page.route never sees a request the worker answers, and on a slow machine the worker takes
 * over before the test's first click (a route set to fail a save let it through). "allow" for the
 * tests of the worker itself.
 * `browserArgs`: Chromium switches for this test's browser only. `classicScrollbars`: Chromium draws its
 * scrollbars in the layout as a desktop with a mouse does (Playwright hides them in headless by default).
 */
export async function start({ seed, viewport, env: extraEnv, userAgent, bare = false, devBuild = false, viteDev = false, serviceWorkers = "block", browserArgs = [], classicScrollbars = false } = {}) {
  // A port nothing listens on, out of the outgoing-connection range (see freePort.mjs): a
  // random one could be another app's (the Docker stacks'), whose health check would
  // answer for a server still starting.
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "ikl-e2e-"));
  // A database that stops answering fails the test, never holds the whole run.
  const admin = new pg.Client({ connectionString: adminUrl(), connectionTimeoutMillis: 15_000, query_timeout: 60_000 });
  const dbName = `ikl_e2e_${process.pid}_${randomBytes(4).toString("hex")}`;
  let connected = false;
  try {
    await admin.connect();
    connected = true;
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } catch (e) {
    // No database to work on: nothing left open or behind either (one made after a
    // timeout gave up on it goes too, when the server still answers).
    if (connected) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const dbUrl = new URL(adminUrl());
  dbUrl.pathname = `/${dbName}`;
  const command = viteDev
    ? ["node_modules/vite/bin/vite.js", "--port", String(port), "--strictPort"]
    : devBuild
      ? ["--import", "tsx", "api/boot.ts"]
      : ["dist/boot.js"];
  const server = spawn(process.execPath, command, {
    cwd: APP,
    env: {
      ...process.env,
      NODE_ENV: devBuild || viteDev ? "development" : "production",
      SERVE_BUILD: devBuild && !viteDev ? "1" : "0",
      // The dev server on this machine only, whatever the developer's .env says (docs/https.md).
      DEV_HOST: "127.0.0.1",
      DEV_ALLOWED_HOSTS: "",
      PORT: String(port),
      DATABASE_URL: dbUrl.toString(),
      SESSION_SECRET: SECRET,
      JIRA_READ_ONLY: "1",
      // Never a real local model from a test: each test that wants one brings its own fixture.
      OLLAMA_URL: "",
      OLLAMA_SIMULATOR: "",
      SYNC_INTERVAL_MIN: "0",
      TZ: "Europe/Rome",
      DOWNLOADS_DIR: join(dir, "downloads"),
      MODULES_DIR: join(dir, "modules"),
      // The audit log's file copy: this run's own folder, never data/audit.
      AUDIT_DIR: join(dir, "audit"),
      // Never the real store Worker; store tests pass their own stub.
      STORE_URL: "off",
      // Nor the real feedback inbox.
      FEEDBACK_URL: "",
      WEATHER: "off",
      // A bare server's admin signs in with this (production otherwise makes a random one).
      INKLEDGER_ADMIN_PASSWORD: "admin",
      // A function: values that need the server's own address (PUBLIC_URL for single sign-on).
      ...(typeof extraEnv === "function" ? extraEnv({ port, base: `http://127.0.0.1:${port}` }) : extraEnv),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", d => (log += d));
  server.stderr.on("data", d => (log += d));
  let client = null;
  let browser = null;
  try {
    const base = `http://127.0.0.1:${port}`;
    // Up, or the test fails here (seeding a database still migrating would fail less clearly).
    // Ours: it says it listens on this port (it migrates first), and then answers. A health
    // answer alone could come from another test's server that took the same port first.
    const listening = viteDev ? `Local:   http://127.0.0.1:${port}/` : `Server running on http://localhost:${port}/`;
    for (let i = 0; ; i++) {
      if (server.exitCode !== null || server.signalCode !== null) throw new Error(`the server stopped before it was up:\n${log}`);
      // Without colour codes: Vite colours its "Local:" line when it thinks the output is a terminal (CI).
      if (log.replace(/\x1b\[[0-9;]*m/g, "").includes(listening)) {
        try {
          if ((await fetch(`${base}/api/health`)).ok) break;
        } catch {
          // not answering yet
        }
      }
      if (i === 300) throw new Error(`the server did not start in 30 s:\n${log}`);
      await new Promise(r => setTimeout(r, 100));
    }
    // The server has applied the migrations: seed through our own connection.
    client = new pg.Client({ connectionString: dbUrl.toString(), connectionTimeoutMillis: 15_000, query_timeout: 60_000 });
    await client.connect();
    const db = { q: sqlHelper(client) };
    const now = Date.now();
    const cookie = randomBytes(32).toString("base64url");
    // bare: the server as it started (its "admin" with the default password), nobody signed in.
    if (!bare) {
    // Mario, signed in, is the server's admin (in place of the one it starts with).
    await db.q("DELETE FROM users");
    await db.q(
      "INSERT INTO users (id, username, password_hash, role, email, display_name, created_at) VALUES (1,?,?,?,?,?,?)",
      "mrossi", null, "admin", "mrossi", "Mario Rossi", now,
    );
    // A new server starts with the AI off (ensureAdmin); here an admin has turned it on, through the real setting.
    await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'true', ?) ON CONFLICT (key) DO UPDATE SET value = 'true'", now);
    // His Jira (connection 1): what his issues below live on.
    await db.q(
      "INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) VALUES (1, 1, 'jira', ?, 'mrossi', 'Mario Rossi', ?, ?, ?)",
      "https://jira.example.it", JSON.stringify({ deployment: "server", authType: "basic", username: "mrossi" }), encrypt("x"), now,
    );
    await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?,?,?,?)",
      createHash("sha256").update(cookie).digest("hex"), 1, now + 86400000, now);
    // Jira must look synced, or the app runs a first sync on open.
    await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (1, ?, ?)", now, now);
    await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (1, 'issues', ?, ?)", now, now);
    const addIssue = (key, summary, favorite = 0) =>
      db.q(
        `INSERT INTO issues (user_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at, favorite)
         VALUES (1, ?, ?, ?, 'To Do', 'To Do', ?, 'Project', 'Task', 'Medium', '[]', 'mrossi', ?, ?, ?)`,
        key, key, summary, key.split("-")[0], `https://jira.example.it/browse/${key}`, now, favorite,
      );
    for (let i = 1; i <= 12; i++) await addIssue(`DEMO-${100 + i}`, `Test task number ${i}`);
    await addIssue("SHOP-7", "Test favorite", 1);
    await db.q("INSERT INTO pinboards (id, user_id, name, position, created_at) VALUES (1, 1, 'My board', 0, ?)", now);
    }
    // Explicit ids above: a test's own rows continue after them.
    await syncSequences(client);
    await seed?.(db);
    await syncSequences(client);

    browser = ENGINE === "webkit" ? await webkit.launch() : await chromium.launch({ executablePath: chromiumPath(), args: browserArgs, ...(classicScrollbars ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {}) });
    const context = await browser.newContext({
      viewport: viewport ?? { width: 1400, height: 900 },
      timezoneId: "Europe/Rome",
      locale: "en-US",
      serviceWorkers,
      ...(userAgent ? { userAgent, isMobile: true, hasTouch: true } : {}),
    });
    if (!bare) await context.addCookies([{ name: `ikl_session_${port}`, value: cookie, url: base }]);
    // Every page of this browser has its API requests tracked for apiIdle and atRest: this context's
    // (a tab the test opens too) and those of any context the test makes on it (another person, a phone).
    context.on("page", tracked);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const made = await newContext(...args);
      made.on("page", tracked);
      return made;
    };
    const page = await context.newPage();
    // E2E_CPU_THROTTLE=4: the page's CPU slowed down as on a loaded CI runner (Chromium only), to shake out
    // a test that only passes on a fast machine.
    const throttle = Number(process.env.E2E_CPU_THROTTLE || 0);
    if (throttle > 1 && ENGINE === "chromium") await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: throttle });
    // A page drawn by the server is live only once React has taken it over (App marks <html data-live>
    // after its first commit; the SSR state node goes earlier, before hydration starts): acting before that
    // clicks on markup with no handlers yet, which a slower machine (CI) shows at random. A page that is not
    // the app (no #root, or a page of its own such as outlook.html) is live as it loads; one whose app never
    // starts is the test's to find out.
    gateNavigation(page);
    const errors = [];
    // The browser's own account of the test, for the artifacts of a failure (capped: a chatty page can't fill the memory).
    const consoleLines = [];
    const note = line => consoleLines.length < 5000 && consoleLines.push(`${new Date().toISOString()} ${line}`);
    const watch = p => {
      p.on("console", m => note(`[${m.type()}] ${m.text()}`));
      p.on("pageerror", e => note(`[pageerror] ${e}`));
      p.on("requestfailed", r => note(`[requestfailed] ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ""}`));
      p.on("load", () => note(`[load] ${p.url()}`));
    };
    watch(page);
    context.on("page", watch);
    // WebKit reports a same-origin fetch started while the page unloads (a refetch after a cancelled save) as a page error, caught or not.
    const unloading = e => ENGINE === "webkit" && /^Fetch API cannot load http:\s*\/*([^/\s]+)\/\S* due to access control checks\.$/.exec(String(e))?.[1] === new URL(base).host;
    // Playwright's own service-worker block, refused in a sandboxed frame (WebKit): no error of the app's.
    const blockRefused = e => ENGINE === "webkit" && serviceWorkers === "block" && String(e) === "SecurityError: Service Worker is disabled because the context is sandboxed and lacks the 'allow-same-origin' flag";
    page.on("pageerror", e => unloading(e) || blockRefused(e) || errors.push(String(e)));
    // A text asked for before the rest of English arrived (contracts/i18n/base.ts): the first load lacks it.
    page.on("console", m => m.type() === "error" && m.text().startsWith("[i18n]") && errors.push(m.text()));
    return {
      base,
      dir,
      page,
      context,
      db,
      errors,
      log: () => log,
      async stop() {
        if (keepArtifacts) {
          // Every page of every context (a test may open its own), as it stands now; never more than a few seconds.
          const pages = browser.contexts().flatMap(c => c.pages());
          const shots = await Promise.all(
            pages.map(async p => ({
              url: p.url(),
              since: await withTimeout(p.evaluate(() => `${Math.round(performance.now())} ms since the page loaded`), 2000).catch(() => "?"),
              png: await withTimeout(p.screenshot({ timeout: 5000 }), 6000).catch(() => null),
              html: await withTimeout(p.content(), 3000).catch(e => `(no HTML: ${e})`),
            })),
          ).catch(() => []);
          snapshots.push({ pages: shots, console: consoleLines, server: log });
        }
        await browser.close().catch(() => {});
        await stopProcess(server);
        try {
          await client.end();
          await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        } finally {
          // Even when the drop fails (and the test with it): no connection or folder left open.
          await admin.end().catch(() => {});
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      },
    };
  } catch (e) {
    // Whatever fails from here on must not leave the server, the browser or the database behind (the run would hang).
    await browser?.close().catch(() => {});
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    await client?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Waits until React has taken over the page (see `start`, which does it after each goto and reload of
 * `page`): a page of another context or a new tab of the test's own is the test's to wait for.
 */
/**
 * Makes page.goto and page.reload wait until the page is live (untilLive) once they resolve. A call that
 * means to resolve earlier says so, per call: `page.goto(url, { live: false })` (a page whose clock is
 * paused, an offline reload served the offline shell); the key is ours and never reaches Playwright.
 */
export function gateNavigation(page) {
  for (const name of ["goto", "reload"]) {
    const original = page[name].bind(page);
    page[name] = async (...args) => {
      const options = args[name === "goto" ? 1 : 0];
      const { live = true, ...rest } = options ?? {};
      const response = await original(...(name === "goto" ? [args[0], rest] : [rest]));
      if (live) await untilLive(page);
      return response;
    };
  }
}

export const untilLive = (p, { timeout = 60_000 } = {}) =>
  p
    .waitForFunction(() => !document.getElementById("inkledger-ssr-state") && (document.documentElement.hasAttribute("data-live") || !document.getElementById("root") || location.pathname.endsWith(".html")), null, { timeout })
    // The wait is on the page's own event; the TTL only keeps a page that never gets there from hanging the
    // run, and expiring it fails here, loudly, never lets the test go on acting on markup with no handlers.
    .catch(e => {
      if (e?.name !== "TimeoutError") throw e;
      throw new Error(`untilLive: the page never went live within ${timeout} ms (${p.url()})`, { cause: e });
    });

/**
 * Reads `read()` until `ok(value)` holds or `timeout` ms pass, and resolves the last value read: the
 * caller asserts on it as before, so a timeout fails there, saying what differs. For state the app
 * writes in its own time (a save after the one in flight), instead of a guessed wait.
 */
export async function until(read, ok, { timeout = 20_000 } = {}) {
  const end = Date.now() + timeout;
  let value = await read();
  while (!(await ok(value)) && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 100));
    value = await read();
  }
  return value;
}

/** A long task: 50 ms of this machine, more when the page's CPU is slowed on purpose (E2E_CPU_THROTTLE, ci:local). */
export const LONG_TASK_MS = 50 * Math.max(1, Number(process.env.E2E_CPU_THROTTLE || 1));

// Waiting on what happens, never on time (scripts/check-test-waits.mjs bans fixed waits in tests):
// the kit below is where any polling lives.

/**
 * Waits until the animations running now have finished (`Animation.finished`, each one), then a frame,
 * in rounds until a round finds none running: a menu slid in, a toast faded, what is drawn is final.
 * Endless ones (a spinner) aside. A bar that grows every second starts a new animation each tick, so
 * "none running" may never hold while a timer runs: after `rounds` rounds it stops waiting and resolves
 * false (true when the page stood still), for a caller that needs stillness to assert on.
 */
export async function settled(page, { rounds = 5 } = {}) {
  for (let round = 0; round < rounds; round++) {
    const running = await page
      .evaluate(() => {
        const moving = document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity);
        return Promise.all(moving.map(a => a.finished.catch(() => undefined))).then(() => moving.length);
      })
      // The page navigated meanwhile: the new one's animations are the next round's.
      .catch(e => {
        if (/context was destroyed|navigat/i.test(String(e))) return -1;
        throw e;
      });
    if (running === 0) return true;
    await painted(page);
  }
  return false;
}

/** The page has painted `frames` more frames: a change already made is on screen (not a guess of time). */
export const painted = (page, frames = 2) =>
  page.evaluate(n => new Promise(resolve => {
    const step = left => (left === 0 ? resolve(undefined) : requestAnimationFrame(() => step(left - 1)));
    step(n);
  }), frames);

/**
 * The next answer of a tRPC procedure (`proc`, e.g. "desks.setCurrent"), optionally only one whose
 * request body passes `match`: start it BEFORE the action that sends it, await it after.
 */
export const answered = (page, proc, match = () => true) =>
  page.waitForResponse(r => trpcProcs(r.url()).includes(proc) && match(r.request().postData() ?? ""));

/**
 * Tracks `page`'s API requests in flight (sent, not yet answered or failed) for apiIdle and atRest, and
 * returns it. Every page of the harness's browser is tracked already; for a page of a browser of the
 * test's own. Calling it again changes nothing.
 */
export function tracked(page) {
  if (page.__apiInFlight) return page;
  page.__apiInFlight = new Set();
  page.on("request", r => r.url().includes("/api/") && page.__apiInFlight.add(r));
  for (const done of ["requestfinished", "requestfailed"]) page.on(done, r => page.__apiInFlight.delete(r));
  return page;
}

/** The live event stream (open as long as the page is): never "in flight" for the waits below. */
const liveStream = r => new URL(r.url()).pathname.startsWith("/api/events");

/**
 * No API request of the page in flight but the live event stream and those `held(request)` marks (a test
 * holding a route itself): what was sent has its answer. Fails, never returns, when the page doesn't come to rest.
 */
export async function apiIdle(page, { timeout = 20_000, held = () => false } = {}) {
  const busy = () => [...tracked(page).__apiInFlight].filter(r => !liveStream(r) && !held(r)).length;
  const left = await until(busy, n => n === 0, { timeout });
  if (left !== 0) throw new Error(`apiIdle: ${left} API request(s) still in flight after ${timeout} ms`);
}

/**
 * The page at rest: React has taken it over (untilLive); rounds of a painted frame and every request
 * answered (the API's, apiIdle, and the code and files it loads) until a round sends nothing new, so what
 * a redraw sends in turn has its answer too; then nothing says aria-busy (a lazy part
 * React has not revealed yet: it holds one back a while even with its code here), the fonts are in
 * (document.fonts.ready), the animations are done (settled) and drawn. `held(request)` marks requests the
 * test holds itself, left out.
 */
export async function atRest(page, { held = () => false } = {}) {
  await untilLive(page);
  let sent = 0;
  const open = new Set();
  const count = r => {
    if (liveStream(r) || held(r)) return;
    sent++;
    open.add(r);
  };
  const done = r => open.delete(r);
  page.on("request", count);
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  try {
    for (let round = 0; ; round++) {
      if (round === 20) assert.fail("the page never came to rest");
      const before = sent;
      await painted(page);
      await apiIdle(page, { held });
      if ((await until(() => open.size, n => n === 0, { timeout: 10_000 })) !== 0) assert.fail("a request of the page never ended");
      // A frame after the answers: what they make the page send next (a query enabled by one) is sent by then.
      await painted(page);
      if (sent === before) break;
    }
  } finally {
    page.off("request", count);
    page.off("requestfinished", done);
    page.off("requestfailed", done);
  }
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await settled(page);
  await painted(page);
}

/**
 * Scrolling has stopped: the scroll positions read the same for `frames` painted frames running (at most
 * `max` frames). `target` a page: the window and every element that scrolls (with `focus`, the focused
 * control's place too: the page moves a covered one into view a frame after the focus lands); a locator:
 * that element's own scroll, with `moved` only once it has left where it was. Resolves true when it held
 * still, false after `max` frames: the caller asserts where never stopping is a failure.
 */
export const scrollStill = (target, { frames = 3, max = 240, focus = false, moved = false } = {}) =>
  // A page is read through its root element, standing for the whole page.
  ("mainFrame" in target ? target.locator(":root") : target).evaluate(
    (root, { whole, frames, max, focus, moved }) =>
      new Promise(done => {
        const at = () => {
          if (!whole) return `${root.scrollLeft},${root.scrollTop}`;
          const r = focus ? document.activeElement?.getBoundingClientRect() : null;
          const scrollers = [...document.querySelectorAll("*")].filter(e => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth);
          return [scrollX, scrollY, ...scrollers.map(e => `${e.scrollTop},${e.scrollLeft}`), r ? `${r.top},${r.left}` : ""].join();
        };
        const start = at();
        let last = start, same = 0, count = 0;
        const tick = () => {
          const now = at();
          same = now === last && (!moved || now !== start) ? same + 1 : 0;
          last = now;
          if (same >= frames) done(true);
          else if (++count > max) done(false);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { whole: "mainFrame" in target, frames, max, focus, moved },
  );

/**
 * The page drawn in the look asked: the media emulated, <html> marked dark or not (next-themes), and when
 * `contrast` is given, data-contrast high for "more" and not otherwise; then its transitions run out
 * (settled) and drawn: what axe reads is final.
 */
export async function inLook(page, colorScheme, contrast) {
  await page.emulateMedia(contrast ? { colorScheme, contrast } : { colorScheme });
  await page.waitForFunction(
    ([dark, high]) => document.documentElement.classList.contains("dark") === dark && (high === null || (document.documentElement.dataset.contrast === "high") === high),
    [colorScheme === "dark", contrast ? contrast === "more" : null],
  );
  await painted(page);
  await settled(page);
}

/**
 * An open dialog in every look a person may have (light and dark, high contrast, both densities, 390 and 320 px
 * wide): inside the window, its text inside it, nothing axe refuses. `shot`: a file each, for a person to look at.
 */
export async function dialogInEveryLook(page, dialog, shot) {
  await page.evaluate(AXE);
  for (const width of [390, 320]) {
    await resized(page, width, 844);
    for (const density of ["compact", "comfortable"]) {
      await page.evaluate(d => void (document.documentElement.dataset.density = d), density);
      for (const [scheme, contrast] of [["light", "no-preference"], ["dark", "no-preference"], ["light", "more"], ["dark", "more"]]) {
        await inLook(page, scheme, contrast);
        const look = `${width} ${density} ${scheme} ${contrast}`;
        const box = await dialog.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 844, `${look}: ${JSON.stringify(box)}`);
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), `${look}: wider than its dialog`);
        if (shot) await page.screenshot({ path: `${shot}-${look.replaceAll(" ", "-")}.png` });
        const bad = await page.evaluate(async () => (await axe.run("[role=alertdialog], [role=dialog]")).violations.map(v => v.id));
        assert.deepEqual(bad, [], look);
      }
    }
  }
}

/** The window at `width`×`height`: the page has seen the new size (innerWidth), laid out, drawn and settled for it. */
export async function resized(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForFunction(w => window.innerWidth === w, width);
  await painted(page);
  await settled(page);
}

/**
 * Waits until `check()` returns something truthy (a stored row, a request seen; a thrown error counts as
 * not yet), and resolves it. Fails with the check's last error, else "timed out waiting for `what`".
 */
export async function waitFor(check, what = "the condition", { timeout = 10_000 } = {}) {
  let last = null;
  const value = await until(
    async () => {
      try {
        const v = await check();
        last = null;
        return v;
      } catch (e) {
        last = e;
        return undefined;
      }
    },
    Boolean,
    { timeout },
  );
  if (value) return value;
  throw last ?? new assert.AssertionError({ message: `timed out waiting for ${what}` });
}

/** The current desk as stored (null while there is none). */
export const storedDesk = async db => JSON.parse((await db.q("SELECT layout FROM desks WHERE user_id = 1 AND name IS NULL"))[0]?.layout ?? "null");

/** The stored desk once `ok(desk)` holds: saves go one at a time (useDesk), the last lands after the ones before it. */
export const storedDeskWhen = (db, ok, opts) => until(() => storedDesk(db), desk => desk !== null && ok(desk), opts);

/** Runs `body` against a fresh app (see `start`), then asserts no page errors and stops it. */
export async function withApp(opts, body) {
  const app = await start(opts);
  try {
    await body(app);
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
}

/**
 * Holds every request `matcher` matches on `target` (a page or context) until `release()`, then lets it through.
 * With `{ holdAnswer: true }` the server answers at once and only its answer is held (a slow network, or a slow
 * part of a batch): `served` resolves when the server has answered the first such request.
 * With `{ fallback: true }` a released request goes on to the routes set before this one (a `fakeProcedures`
 * answer) instead of straight to the server.
 */
export async function holdRoute(target, matcher, { holdAnswer = false, fallback = false } = {}) {
  let release = () => {};
  const held = new Promise(r => (release = r));
  let answer = () => {};
  const served = new Promise(r => (answer = r));
  await target.route(matcher, async route => {
    if (!holdAnswer) {
      await held;
      return fallback ? route.fallback() : route.continue();
    }
    // A slow batch (a tracker that does not answer) may take long: as long as a test waits.
    const response = await route.fetch({ timeout: 60_000 });
    answer();
    await held;
    await route.fulfill({ response });
  });
  return { release, served };
}

/** The tRPC procedure names a (possibly batched) request url carries. */
export function trpcProcs(url) {
  return decodeURIComponent(new URL(url).pathname.split("/api/trpc/")[1] ?? "").split(",");
}

/** Asks a process to stop, for 5 s at most: one that outlives its test would hold the whole run open. One stopped already: nothing to wait for. */
export async function stopProcess(child) {
  const stopped = () => child.exitCode !== null || child.signalCode !== null;
  if (stopped()) return;
  const exited = new Promise(r => child.once("exit", r));
  child.kill("SIGTERM");
  let timer;
  await Promise.race([exited, new Promise(r => (timer = setTimeout(r, 5000)))]);
  clearTimeout(timer); // or the test file waits it out
  if (!stopped()) child.kill("SIGKILL");
}

/**
 * Waits, if needed, so a test about "today" runs whole inside one day: not in the
 * last `before` ms of a day, nor in the first `after` ms (a block never starts
 * before midnight). Give such a test a timeout above the longest wait.
 */
export async function awayFromMidnight(before = 2 * 60_000, after = 3 * 60_000) {
  const now = Date.now();
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const next = new Date(midnight + 36 * 3600_000).setHours(0, 0, 0, 0);
  const until = next - now < before ? next + after : now - midnight < after ? midnight + after : now;
  if (until > now) await new Promise(r => setTimeout(r, until - now));
}

/**
 * A working day around the clock, every day, no breaks: where a test's block lands
 * doesn't depend on the hour it runs at (the default 9:00–18:00 with lunch refuses a
 * block reaching before 9:00 and splits one over lunch). Seed it in a test's `seed`.
 */
export const allDaySchedule = db =>
  db.q(
    "INSERT INTO work_schedules (user_id, valid_from, schedule, created_at) VALUES (1, '1970-01-01', ?, ?)",
    JSON.stringify(Array.from({ length: 7 }, () => ({ enabled: true, start: "00:00", end: "23:59", breaks: [] }))),
    Date.now(),
  );

/** Minutes since local midnight, now. */
export const minutesToday = () => {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
};

/**
 * Too near midnight for a test about "today": in the last `before` ms of a day or its first
 * `after` ms. For `skip`, when waiting it out (awayFromMidnight) would outlast the test's timeout.
 */
export const nearMidnight = (before, after) => {
  const ms = Date.now() - new Date().setHours(0, 0, 0, 0);
  return ms < after || 86_400_000 - ms < before;
};

/** A day as the app keys it (YYYY-MM-DD, local time). */
export const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The last working day (Monday to Friday) before today, at this time of day. */
export function lastWorkday() {
  const d = new Date();
  do d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d;
}

/** This machine's private address, for a fake tracker: the app never lets a tracker resolve to loopback (api/lib/security.ts). */
export function privateAddress() {
  const found = Object.values(networkInterfaces())
    .flat()
    .find(a => a && a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address));
  assert.ok(found, "a private IPv4 address on this machine");
  return found.address;
}

/** axe-core's source, to evaluate in a page before `axe.run`. */
export const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");


/** Pretends to be the native app's window: records the commands it gets. */
export async function mockNative(context, answers = {}) {
  await context.addInitScript(a => {
    const calls = JSON.parse(sessionStorage.getItem("native-calls") || "[]");
    window.__nativeCalls = calls;
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          calls.push([cmd, args ?? null]);
          sessionStorage.setItem("native-calls", JSON.stringify(calls));
          return a[cmd];
        },
      },
      event: { listen: async () => () => {} },
    };
  }, answers);
}

/**
 * Answers some tRPC procedures with fixed data (what would come live from
 * Jira, which tests never reach). `fake` maps "issues.description" → data.
 * Works with batched calls: only the named procedures are replaced.
 */
export async function fakeProcedures(page, fake) {
  await page.route(/\/api\/trpc\//, async route => {
    const url = new URL(route.request().url());
    const names = trpcProcs(url);
    if (!names.some(n => n in fake)) return route.continue();
    const res = await route.fetch().catch(() => null);
    let body = [];
    try {
      body = res ? await res.json() : [];
    } catch {
      body = [];
    }
    const out = names.map((n, i) => (n in fake ? { result: { data: { json: fake[n] } } } : body[i] ?? body));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(out) });
  });
}
