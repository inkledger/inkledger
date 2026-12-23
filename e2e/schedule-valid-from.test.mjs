// Settings → Work schedule: a new version is valid from today, and "today" moves on at midnight even
// with the page left open (a version saved the next morning never reaches back to a day already closed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { dayKey, until, withApp } from "./harness.mjs";

test("the valid-from date follows the day when the page stays open past midnight", () =>
  withApp({}, async ({ page, base }) => {
    const evening = new Date();
    evening.setHours(23, 58, 0, 0);
    const next = new Date(evening);
    next.setDate(next.getDate() + 1);
    await page.clock.install({ time: evening });
    await page.goto(base + "/settings/schedule");
    const from = page.getByLabel("Valid from");
    assert.equal(await until(() => from.inputValue(), value => value === dayKey(evening)), dayKey(evening));
    // Past midnight: the page's day changes (its midnight timer), nothing typed in the field.
    await page.clock.fastForward("05:00");
    assert.equal(await until(() => from.inputValue(), value => value === dayKey(next)), dayKey(next), "today, not the day the page opened");
  }));
