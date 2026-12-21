// The harness's gates fail loudly: a page that never goes live (untilLive) or never stops being aria-busy
// (still) rejects with a message saying so, instead of letting the test go on acting and measuring on it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { chromiumPath } from "../scripts/chromium.mjs";
import { tracked, untilLive } from "./harness.mjs";
import { still } from "./visual-sweep.mjs";

let browser;
let page;
before(async () => {
  browser = await chromium.launch({ executablePath: chromiumPath() });
  page = await browser.newPage();
  tracked(page);
});
after(() => browser?.close());

// A short TTL: these pages never get there, so the gate has to give up and say so.
const TTL = 300;

test("untilLive rejects, saying so, on a page that never went live", async () => {
  await page.setContent('<div id="root"></div>');
  await assert.rejects(untilLive(page, { timeout: TTL }), /never went live/);
});

test("untilLive resolves once the page goes live", async () => {
  await page.setContent('<div id="root"></div>');
  const live = untilLive(page, { timeout: 10_000 });
  await page.evaluate(() => document.documentElement.setAttribute("data-live", ""));
  await live;
});

test("still rejects, saying so, on a part that stays aria-busy", async () => {
  await page.setContent('<div aria-busy="true">loading</div>');
  await assert.rejects(still(page, { timeout: TTL }), /still aria-busy/);
});

test("still resolves on a quiet page", async () => {
  await page.setContent("<p>done</p>");
  await still(page);
});
