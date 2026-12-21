#!/usr/bin/env node
// The screenshots of the site and the README (docs/media/SHOTLIST.md), taken from the static demo
// as GitHub Pages serves it (dist-pages/, `pnpm pages:build` first): the demo company's data, the
// app's current look, no server and no tracker. The clock is fixed on a working afternoon, so a run
// today and one next month show the same day. PNGs go to --out (default dist-pages/shots); WebP
// copies (cwebp) to docs/media with --publish.
//   node scripts/site-shots.mjs [--only hero,board] [--out dir] [--publish]
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright-core";
import { APP, atRest } from "../e2e/harness.mjs";
import { chromiumPath } from "./chromium.mjs";

const PAGES = join(APP, "dist-pages");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : null;
};
const only = arg("only") ? new Set(arg("only").split(",")) : null;
const OUT = arg("out") ?? join(PAGES, "shots");
const PUBLISH = process.argv.includes("--publish");
/** A Wednesday afternoon in Rome: the demo moves its data to the visitor's own week and clock. */
const AT = Date.parse("2026-12-16T16:40:00+01:00");
const ZONE = "Europe/Rome";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webp": "image/webp" };

const DESKTOP = { width: 1440, height: 900, scale: 2 };
const PHONE = { width: 390, height: 844, scale: 3, mobile: true };

/**
 * The shots: file name (without extension), page, what to do before, and how to frame it.
 * clip: a locator the picture is cut to; dark: the dark look; size: the window (DESKTOP by default).
 */
const SHOTS = [
  { name: "hero", path: "/" },
  // The social preview (og:image), kept as a PNG: 1200 × 630, as the networks crop it.
  { name: "dashboard", path: "/", size: { width: 1200, height: 630, scale: 1 }, png: true },
  { name: "timeline", path: "/", clip: (p) => p.getByText("Hours of the day", { exact: true }).locator("xpath=ancestor::section[1]") },
  {
    name: "fill-the-gap",
    path: "/",
    before: async (p) => {
      await p.getByRole("button", { name: /^Log missing time from .*, \d+ min$/ }).first().click();
      await p.getByRole("dialog", { name: "Fill the gap" }).waitFor();
    },
  },
  { name: "timesheet-week", path: "/timesheet" },
  { name: "board", path: "/board" },
  { name: "issue", path: "/issues/APP-214" },
  { name: "reports", path: "/reports" },
  { name: "team-time", path: "/team" },
  { name: "desk", path: "/issues/desk" },
  { name: "notifications", path: "/notifications" },
  {
    name: "chat",
    path: "/notifications?tab=chat",
    before: async (p) => {
      await p.getByRole("main").getByText("Crash when rotating the camera screen on Android 15").first().click();
    },
  },
  {
    name: "notes",
    path: "/notes",
    before: async (p) => {
      await p.getByRole("main").getByText("Sprint 42", { exact: true }).click();
      await atRest(p);
      await p.getByRole("treeitem", { name: /^Offline sync: decisions/ }).click();
    },
  },
  { name: "ideas", path: "/ideas" },
  {
    name: "work",
    path: "/notes/work?view=all&state=all",
    before: async (p) => {
      await p.getByRole("main").getByText("APP-214").first().click();
      await atRest(p);
      await p.getByRole("main").getByText("Resolution 1", { exact: true }).first().click();
    },
  },
  {
    name: "assessments",
    path: "/notes/work?view=batches&state=all",
    before: async (p) => {
      await p.getByRole("main").getByText(/^Bug triage/).first().click();
      await atRest(p);
      await p.getByRole("main").getByText(/^WEB-520 /).first().click();
      await atRest(p);
      await p.getByRole("main").getByText(/^Assessment 1/).first().click();
    },
  },
  { name: "status-advance", path: "/settings/statusPolicies" },
  // The feature pages (site/features.tsx).
  {
    name: "search",
    path: "/",
    before: async (p) => {
      await p.keyboard.press("ControlOrMeta+k");
      await p.getByRole("dialog", { name: "Search" }).waitFor();
      await p.keyboard.type("app");
      await p.getByRole("dialog", { name: "Search" }).getByText("APP-214").first().waitFor();
    },
  },
  { name: "issues", path: "/issues" },
  { name: "diary", path: "/notes/diary" },
  { name: "pinboard", path: "/pinboard" },
  { name: "trackers", path: "/settings/connections" },
  { name: "appearance", path: "/settings/appearance" },
  { name: "users", path: "/settings/users" },
  { name: "audit", path: "/settings/audit" },
  { name: "backup", path: "/settings/backup" },
  { name: "dashboard-dark", path: "/", dark: true },
  { name: "mobile-dashboard", path: "/", size: PHONE },
  { name: "mobile-timesheet", path: "/timesheet", size: PHONE },
];

function serve() {
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://pages").pathname;
    let file = path.startsWith("/inkledger/") ? join(PAGES, path.slice("/inkledger".length)) : null;
    if (file && existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!file || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end(readFileSync(join(PAGES, "404.html")));
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function main() {
  if (!existsSync(join(PAGES, "demo", "index.html"))) throw new Error("no dist-pages/demo: run `pnpm pages:build` first");
  mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/inkledger/demo`;
  const browser = await chromium.launch({ executablePath: chromiumPath() });
  const missing = [];
  try {
    for (const shot of SHOTS) {
      if (only && !only.has(shot.name)) continue;
      const size = shot.size ?? DESKTOP;
      const context = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        deviceScaleFactor: size.scale,
        isMobile: size.mobile ?? false,
        hasTouch: size.mobile ?? false,
        colorScheme: shot.dark ? "dark" : "light",
        timezoneId: ZONE,
        locale: "en-US",
        serviceWorkers: "block",
      });
      await context.clock.install({ time: AT });
      const page = await context.newPage();
      page.on("console", (m) => {
        if (m.text().startsWith("[demo] not recorded")) missing.push(`${shot.name}: ${m.text()}`);
      });
      await page.goto(base + shot.path);
      await atRest(page);
      // The demo's own notice is not part of the app.
      await page.addStyleTag({ content: "[data-sonner-toaster]{display:none !important}" });
      if (shot.before) {
        await shot.before(page);
        await atRest(page);
      }
      await page.evaluate(() => document.fonts.ready);
      const file = join(OUT, `${shot.name}.png`);
      if (shot.clip) await shot.clip(page).screenshot({ path: file, animations: "disabled" });
      else await page.screenshot({ path: file, animations: "disabled" });
      process.stdout.write(`shot ${shot.name}\n`);
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (missing.length) console.error(`Answers the demo doesn't have:\n  ${[...new Set(missing)].join("\n  ")}`);
  if (PUBLISH) {
    for (const shot of SHOTS) {
      if (only && !only.has(shot.name)) continue;
      const png = join(OUT, `${shot.name}.png`);
      if (shot.png) copyFileSync(png, join(APP, "docs/media", `${shot.name}.png`));
      else execFileSync("cwebp", ["-quiet", "-q", "82", "-resize", String(shot.size?.mobile ? 780 : 1600), "0", png, "-o", join(APP, "docs/media", `${shot.name}.webp`)]);
    }
  }
}

await main();
