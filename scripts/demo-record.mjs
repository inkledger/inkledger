#!/usr/bin/env node
// Records the static demo's answers (docs/work/public-site.md): the production bundle (dist/,
// `pnpm build` first) on a throwaway database seeded with the demo (api/demo/seed.ts), a browser
// signed in as the demo account visiting every page, and each tRPC answer kept with its input.
// Writes dist-pages/recording.json, which `vite build -c vite.demo.config.ts` ships with the demo.
// The server and the browser run in a zone where it is mid-afternoon, so the day looks full; the
// demo moves everything to its visitor's week and clock (src/demo/clock.ts).
//   node scripts/demo-record.mjs
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { chromium } from "playwright-core";
import { adminUrl, atRest, tracked } from "../e2e/harness.mjs";
import { chromiumPath } from "./chromium.mjs";
import { freePort } from "./freePort.mjs";

const APP = new URL("..", import.meta.url).pathname;
const OUT = join(APP, "dist-pages/recording.json");
const PASSWORD = "demo-recording";

/** The pages the demo shows, in the order a visitor would open them. */
export const DEMO_ROUTES = [
  "/",
  "/issues",
  "/issues/APP-214",
  "/issues/WEB-512",
  "/issues/APP-221",
  "/timesheet",
  "/board",
  "/reports",
  "/notifications",
  "/pinboard",
  "/notes",
  "/todos",
  "/issues/desk",
  "/team",
  "/settings",
];

/**
 * A fixed-offset zone where it is now about 16:40 (Etc/GMT names count the other way round).
 * Returns the zone and its offset in minutes east of UTC.
 */
function afternoonZone(now = new Date()) {
  const utc = now.getUTCHours() + now.getUTCMinutes() / 60;
  let offset = Math.round(16 + 40 / 60 - utc);
  if (offset > 14) offset -= 24;
  if (offset < -12) offset += 24;
  return { zone: offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`, offsetMinutes: offset * 60 };
}

async function main() {
  const { zone, offsetMinutes } = afternoonZone();
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "ikl-demo-record-"));
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const dbName = `ikl_demo_record_${randomBytes(4).toString("hex")}`;
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl());
  dbUrl.pathname = `/${dbName}`;
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    DATABASE_URL: dbUrl.toString(),
    SESSION_SECRET: randomBytes(32).toString("hex"),
    CREDENTIALS_KEY: randomBytes(32).toString("hex"),
    PROVIDERS_READ_ONLY: "1",
    JIRA_READ_ONLY: "1",
    SYNC_INTERVAL_MIN: "0",
    STORE_URL: "off",
    FEEDBACK_URL: "",
    WEATHER: "off",
    OLLAMA_URL: "",
    OLLAMA_SIMULATOR: "",
    TZ: zone,
    INKLEDGER_ADMIN_PASSWORD: "admin",
    DOWNLOADS_DIR: join(dir, "downloads"),
    MODULES_DIR: join(dir, "modules"),
    AUDIT_DIR: join(dir, "audit"),
  };
  const server = spawn(process.execPath, ["dist/boot.js"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  let browser = null;
  try {
    const base = `http://127.0.0.1:${port}`;
    const up = await new Promise((resolve) => {
      const check = async () => {
        if (server.exitCode !== null) return resolve(false);
        if (log.includes(`Server running on http://localhost:${port}/`)) {
          try {
            if ((await fetch(`${base}/api/health`)).ok) return resolve(true);
          } catch {
            // not answering yet
          }
        }
        setTimeout(check, 100);
      };
      void check();
    });
    if (!up) throw new Error(`the server did not start:\n${log}`);
    execFileSync(process.execPath, ["dist/cli.js", "seed-demo", "--password", PASSWORD], { cwd: APP, env, stdio: ["ignore", "inherit", "inherit"] });
    const recordedAt = Date.now();

    browser = await chromium.launch({ executablePath: chromiumPath() });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: zone, locale: "en-US", serviceWorkers: "block" });
    const signIn = await context.request.post(`${base}/api/trpc/auth.login`, { data: { json: { username: "alex", password: PASSWORD } } });
    if (!signIn.ok()) throw new Error(`sign-in failed: ${signIn.status()} ${await signIn.text()}`);
    const page = tracked(await context.newPage());
    // Without the server's rendered state the page asks for everything itself, so every answer is recorded.
    await page.route(`${base}/**`, async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await route.fetch();
      const html = (await response.text()).replace(/<script id="inkledger-ssr-state"[^>]*>[\s\S]*?<\/script>/, "");
      await route.fulfill({ response, body: html });
    });

    /** path + input (as sent, superjson) → output (superjson); the last answer wins. */
    const answers = new Map();
    const pending = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (!url.pathname.startsWith("/api/trpc/") || response.request().method() !== "GET") return;
      pending.push(
        (async () => {
          const paths = decodeURIComponent(url.pathname.slice("/api/trpc/".length)).split(",");
          const inputs = url.searchParams.has("input") ? JSON.parse(url.searchParams.get("input")) : {};
          const body = await response.json().catch(() => null);
          if (!Array.isArray(body)) return;
          paths.forEach((path, i) => {
            const item = body[i];
            if (!item?.result) return; // errors are not replayed: the demo says "not recorded"
            const input = inputs[String(i)] ?? null;
            answers.set(`${path} ${JSON.stringify(input)}`, { path, input, output: item.result.data });
          });
        })(),
      );
    });
    for (const route of DEMO_ROUTES) {
      await page.goto(`${base}${route}`);
      await atRest(page);
      process.stdout.write(`recorded ${route}\n`);
    }
    await Promise.all(pending);
    mkdirSync(join(APP, "dist-pages"), { recursive: true });
    writeFileSync(OUT, JSON.stringify({ recordedAt, offsetMinutes, answers: [...answers.values()] }));
    console.log(`${answers.size} answers recorded in ${zone} → ${OUT}`);
  } finally {
    await browser?.close();
    server.kill();
    await new Promise((r) => (server.exitCode !== null ? r() : server.once("exit", r)));
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
