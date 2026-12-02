// Many timers side by side: the sidebar's card shows the last started and two more, and every one of the
// others is a click away in the list of all of them, each a link to its issue with its pause and stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startTimer, withApp } from "./harness.mjs";

const quiet = db => db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");

test("five timers at once: the list of all of them reaches each, and opens the issue of one the card does not show", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: quiet }, async ({ page, base }) => {
    await page.goto(`${base}/issues`);
    for (const key of ["DEMO-101", "DEMO-102", "DEMO-103", "DEMO-104", "DEMO-105"]) await startTimer(page, key, { mode: "both" });
    const also = page.getByRole("list", { name: "Also running" });
    // The card: DEMO-105 leads, two more below it; DEMO-101 and DEMO-102 are not on it.
    await also.getByRole("button", { name: "Show all 5 timers" }).click();
    const all = page.getByRole("list", { name: "All running timers" });
    for (const key of ["DEMO-101", "DEMO-102", "DEMO-103", "DEMO-104", "DEMO-105"]) {
      await all.getByRole("link", { name: new RegExp(key) }).waitFor();
      await all.getByRole("button", { name: `Pause timer ${key}` }).waitFor();
    }
    await all.getByRole("link", { name: /DEMO-101/ }).click();
    await page.waitForURL(/\/issues\/(1\/)?DEMO-101|DEMO-101/);
    assert.match(page.url(), /DEMO-101/);
  }));
