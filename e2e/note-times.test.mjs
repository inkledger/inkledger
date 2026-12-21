// An issue left open: the times of its private notes move on with the clock ("just now", then "10 minutes
// ago"), and one written later never reads as in the future.
import { test } from "node:test";
import { withApp } from "./harness.mjs";

test("a private note's time moves on while its issue stays open", () =>
  withApp({}, async ({ page, base }) => {
    await page.clock.install();
    await page.goto(base + "/issues/DEMO-105");
    await page.getByRole("tab", { name: "Private notes" }).click();
    const notes = page.locator("[data-private-notes]");
    const item = notes.locator("[data-private-note]").filter({ hasText: "Call the client back" }).first();
    await notes.getByLabel("New private note").fill("Call the client back");
    await notes.getByRole("button", { name: "Add note" }).click();
    await item.locator("time").filter({ hasText: "just now" }).waitFor();
    // Half a minute past ten: no rounding at the edge of the minute decides it.
    await page.clock.fastForward("10:30");
    await item.locator("time").filter({ hasText: "10 minutes ago" }).waitFor();
  }));
