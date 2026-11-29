// A field kept in the URL (the catalogue's search) keeps every key typed on a busy page: the router
// takes the new URL a render or more later (a transition), and the box showed the old text meanwhile,
// so React put it back and the next key landed on it ("safari" became "fai").
import { test } from "node:test";
import assert from "node:assert/strict";
import { ENGINE, withApp } from "./harness.mjs";

test("a search typed fast on a slow page keeps every key", { skip: ENGINE !== "chromium" && "the CPU is slowed through CDP (Chromium only)" }, () =>
  withApp({}, async ({ page, context, base }) => {
    await page.goto(base + "/issues");
    // Slower than E2E_CPU_THROTTLE: on an idle machine too, keys come faster than the router's updates.
    await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 20 });
    const box = page.getByRole("searchbox", { name: "Filter the local catalogue" });
    await box.click();
    await box.pressSequentially("login fails on safari");
    assert.equal(await box.inputValue(), "login fails on safari", "every key is in the box");
    await page.waitForURL(u => new URL(u).searchParams.get("q") === "login fails on safari");
  }));
