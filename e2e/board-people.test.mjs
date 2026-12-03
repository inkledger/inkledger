// The Board's People filter (oversight): someone in charge picks people on each connection and the
// board shows the issues assigned to them, read live from their trackers (faked here: tests never
// reach one), never kept in the catalogue. Someone else's card has its ▶ as mine do, and moving it asks first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, inLook, startTimer, withApp } from "./harness.mjs";
import { PHONE, fakeOversight, github, pick, seed } from "./fixtures/people.mjs";

test("pick a person on two connections: the board shows their issues by category, the URL and Back keep them, a ▶ on their cards", () =>
  withApp({ seed }, async ({ page, base }) => {
    await fakeOversight(page, []);
    await page.goto(base + "/board");
    await page.getByRole("button", { name: "Show the issues of people" }).click();
    const list = page.getByRole("listbox", { name: "People whose issues the board shows" });
    // One section per connection, the catalogue's people first.
    await list.getByRole("option", { name: /Giulia Bianchi/ }).waitFor();
    const read = answered(page, "people.issues");
    await pick(page, list, "Giulia Bianchi");
    await read;
    // Several at once: the list stays open.
    await pick(page, list, "Luca Verdi");
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    const chips = page.getByRole("group", { name: "People shown on the board" });
    await chips.getByRole("button", { name: /Giulia Bianchi · Jira/ }).waitFor();
    await chips.getByRole("button", { name: /Luca Verdi · Side projects/ }).waitFor();
    assert.deepEqual(new URL(page.url()).searchParams.get("who")?.split(",").sort(), [`${github}:777`, "1:gbianchi"].sort());
    // By category: their trackers' statuses side by side; whose each card is, said on it.
    const doing = page.getByRole("region", { name: "In progress" });
    await doing.getByText("Migrare i report").waitFor();
    await page.getByRole("region", { name: "To do" }).getByText("Dark mode flickers").waitFor();
    await page.getByText("Assigned to Luca Verdi").waitFor();
    // Not mine, worked on all the same: its timer starts from here.
    await startTimer(page, "DEMO-201");
    assert.equal(await page.getByRole("button", { name: /^Start timer DEMO-1\d\d$/ }).count(), 0, "my own issues are not on the board unless Me is picked");
    // Into an issue and Back: the same people.
    await page.getByRole("link", { name: "DEMO-201", exact: true }).click();
    await page.waitForURL(/\/issues\//);
    await page.goBack();
    await chips.getByRole("button", { name: /Giulia Bianchi · Jira/ }).waitFor();
    await page.getByText("Rivedere il contratto").waitFor();
    // A chip pressed again: that person leaves; Show only mine: my board as always.
    await chips.getByRole("button", { name: /Luca Verdi/ }).click();
    await page.getByText("Dark mode flickers").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Show only mine" }).click();
    await page.getByText("Test task number 1", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("who"), null);
  }));

test("moving someone else's card asks first, then moves it on their tracker by its id", () =>
  withApp({ seed }, async ({ page, base }) => {
    const sent = [];
    const asked = [];
    await fakeOversight(page, sent, asked);
    // A saved link may name a connection gone since (999): left out, never sent; the others still read.
    await page.goto(base + "/board?who=1:gbianchi,999:ghost");
    const card = page.locator("[data-anchor-card]").filter({ hasText: "Rivedere il contratto" });
    await card.getByRole("button", { name: /Actions for/ }).click();
    await page.getByRole("menuitem", { name: "In progress" }).click();
    const dialog = page.getByRole("dialog", { name: "Move DEMO-201 to In corso?" });
    await dialog.getByText(/assigned to Giulia Bianchi, not to you/).waitFor();
    // Cancelled: nothing sent.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(sent.length, 0);
    await card.getByRole("button", { name: /Actions for/ }).click();
    await page.getByRole("menuitem", { name: "In progress" }).click();
    const moved = answered(page, "issues.transition");
    await page.getByRole("dialog").getByRole("button", { name: "Move", exact: true }).click();
    await moved;
    assert.deepEqual(sent, [{ key: "DEMO-201", connectionId: 1, toStatus: "In corso", remoteId: "20201" }]);
    assert.ok(asked.length > 0 && asked.every(a => a.who.every(w => w.connectionId === 1)), JSON.stringify(asked));
  }));

test("on a phone the People list is behind ⋯, opens as a sheet with touch-high rows, and Esc closes it; high contrast too", () =>
  withApp({ seed, viewport: { width: 390, height: 844 }, userAgent: PHONE }, async ({ page, base, db }) => {
    await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, 'standard', 'system') ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast");
    await fakeOversight(page, []);
    await page.goto(base + "/board");
    await inLook(page, "dark", "more");
    assert.equal(await page.getByRole("button", { name: "Show the issues of people" }).isVisible(), false);
    await page.getByRole("main").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "People…" }).click();
    const sheet = page.getByRole("dialog", { name: "People" });
    const option = sheet.getByRole("option", { name: /Giulia Bianchi/ });
    await option.waitFor();
    const box = await option.boundingBox();
    assert.ok(box && box.height >= 44, `a row ${box?.height} px high`);
    await option.click();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    await page.getByRole("group", { name: "People shown on the board" }).getByRole("button", { name: /Giulia Bianchi/ }).waitFor();
    await page.getByText("Rivedere il contratto").waitFor();
  }));
