// The People filter on the Issues list (oversight): the people picked on the Board follow the user to the
// Issues list (sidebar, tab bar, Back) and back, their issues listed there (the catalogue's and those read
// live, each once); clearing on one page clears the other. Someone else's issue read live has no ▶.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, inLook, withApp } from "./harness.mjs";
import { PHONE, fakeOversight, github, pick, seed } from "./fixtures/people.mjs";

const who = page => new URL(page.url()).searchParams.get("who");
const sidebarLink = (page, name) => page.locator("aside").getByRole("link", { name: new RegExp(`^${name}\\b`) }).first();

test("picked on the Board, the same people on Issues via the sidebar; Back keeps them; cleared on Issues, the Board shows mine", () =>
  withApp({ seed }, async ({ page, base }) => {
    await fakeOversight(page, []);
    await page.goto(base + "/board");
    await page.getByRole("button", { name: "Show the issues of people" }).click();
    const list = page.getByRole("listbox", { name: "People whose issues the board shows" });
    await list.getByRole("option", { name: /Giulia Bianchi/ }).waitFor();
    const read = answered(page, "people.issues");
    await pick(page, list, "Giulia Bianchi");
    await read;
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    await page.getByRole("group", { name: "People shown on the board" }).getByRole("button", { name: /Giulia Bianchi/ }).waitFor();

    // To Issues by the sidebar: the same person, their issues listed.
    await sidebarLink(page, "Issues").click();
    await page.waitForURL(/\/issues\?.*who=/);
    assert.equal(who(page), "1:gbianchi");
    const chips = page.getByRole("group", { name: "People shown in the list" });
    await chips.getByRole("button", { name: /Giulia Bianchi/ }).waitFor();
    const table = page.locator("table[data-slot=table]");
    await table.getByText("Rivedere il contratto").waitFor();
    await table.getByText("Migrare i report").waitFor();
    // Done ones only with "Show done", as for mine.
    assert.equal(await table.getByText("Chiudere il trimestre").count(), 0);
    // OPS-9 is in the catalogue and read live too: listed once, the catalogue's (its timer kept).
    assert.equal(await page.locator('tr[data-issue-id="1:OPS-9"]').count(), 1);
    await page.getByRole("button", { name: "Start timer OPS-9" }).first().waitFor();
    // Hers read live: its timer and Log time as on mine, no star, said whose it is.
    await page.getByRole("button", { name: "Start timer DEMO-201" }).waitFor();
    await page.getByRole("button", { name: "Log time on DEMO-201" }).click();
    const logDialog = page.getByRole("dialog").filter({ hasText: "DEMO-201" });
    await logDialog.waitFor();
    await page.keyboard.press("Escape");
    await logDialog.waitFor({ state: "detached" });
    assert.equal(await page.locator('tr[data-issue-id="1:DEMO-201"]').getByRole("button", { name: /favorite/i }).count(), 0);
    await page.locator('tr[data-issue-id="1:DEMO-201"]').getByText("Assigned to Giulia Bianchi").waitFor();
    await page.getByText(/issues? of the people picked/).first().waitFor();

    // Back to the Board and forward again: the same person on both.
    await page.goBack();
    await page.getByRole("group", { name: "People shown on the board" }).getByRole("button", { name: /Giulia Bianchi/ }).waitFor();
    await page.goForward();
    await chips.getByRole("button", { name: /Giulia Bianchi/ }).waitFor();

    // Show only mine on Issues: my list, and the Board too.
    await chips.getByRole("button", { name: "Show only mine" }).click();
    await page.getByText("Test task number 1", { exact: true }).first().waitFor();
    assert.equal(who(page), null);
    await sidebarLink(page, "Board").click();
    await page.waitForURL(/\/board/);
    await page.getByRole("heading", { name: "Board" }).first().waitFor();
    await page.locator("[data-anchor-card]").getByText("Test task number 1", { exact: true }).waitFor();
    assert.equal(who(page), null);
    assert.equal(await page.getByRole("group", { name: "People shown on the board" }).count(), 0);
  }));

test("two people picked on Issues, Show only mine in the picker clears them here and on the Board", () =>
  withApp({ seed }, async ({ page, base }) => {
    await fakeOversight(page, []);
    await page.goto(base + "/issues");
    await page.getByRole("button", { name: "Show the issues of people" }).click();
    const list = page.getByRole("listbox", { name: "People whose issues the list shows" });
    await list.getByRole("option", { name: /Giulia Bianchi/ }).waitFor();
    await pick(page, list, "Giulia Bianchi");
    await pick(page, list, "Luca Verdi");
    await page.locator("table[data-slot=table]").getByText("Dark mode flickers").waitFor();
    assert.deepEqual(who(page)?.split(",").sort(), [`${github}:777`, "1:gbianchi"].sort());
    // The picker's own way back to mine, while it is open.
    await page.locator('[data-slot="popover-content"]').getByRole("button", { name: "Show only mine" }).click();
    await list.waitFor({ state: "detached" });
    assert.equal(who(page), null);
    await page.getByText("Test task number 1", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("group", { name: "People shown in the list" }).count(), 0);
    await sidebarLink(page, "Board").click();
    await page.waitForURL(/\/board/);
    await page.getByRole("heading", { name: "Board" }).first().waitFor();
    await page.locator("[data-anchor-card]").getByText("Test task number 1", { exact: true }).waitFor();
    assert.equal(who(page), null);
  }));

test("on a phone (high contrast): the picker opens as a sheet beside Filters, the tab bar carries the people to the Board, the sheet clears them", () =>
  withApp({ seed, viewport: { width: 390, height: 844 }, userAgent: PHONE }, async ({ page, base, db }) => {
    await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, 'standard', 'system') ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast");
    await fakeOversight(page, []);
    await page.goto(base + "/issues");
    await inLook(page, "dark", "more");
    await page.getByRole("button", { name: "Show the issues of people" }).click();
    const sheet = page.getByRole("dialog", { name: "People" });
    const option = sheet.getByRole("option", { name: /Giulia Bianchi/ });
    await option.waitFor();
    const box = await option.boundingBox();
    assert.ok(box && box.height >= 44, `a row ${box?.height} px high`);
    await option.click();
    const clear = sheet.getByRole("button", { name: "Show only mine" });
    const target = await clear.boundingBox();
    assert.ok(target && target.height >= 44, `Show only mine ${target?.height} px high`);
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    const cards = page.locator("ul li[data-issue-id]");
    await cards.filter({ hasText: "Rivedere il contratto" }).first().waitFor();
    await page.getByRole("button", { name: "Start timer DEMO-201" }).waitFor();
    // The tab bar to the Board: the same person.
    await page.locator("nav").getByRole("link", { name: "Board", exact: true }).last().click();
    await page.waitForURL(/\/board/);
    await page.getByRole("group", { name: "People shown on the board" }).getByRole("button", { name: /Giulia Bianchi/ }).waitFor();
    assert.equal(who(page), "1:gbianchi");
    // The Board's sheet clears them: back to mine on both.
    await page.getByRole("main").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: /^People/ }).click();
    const boardSheet = page.getByRole("dialog", { name: "People" });
    await boardSheet.getByRole("button", { name: "Show only mine" }).click();
    await boardSheet.waitFor({ state: "detached" });
    assert.equal(who(page), null);
    await page.locator("nav").getByRole("link", { name: "Issues", exact: true }).last().click();
    await page.waitForURL(/\/issues/);
    await page.getByText("Test task number 1", { exact: true }).first().waitFor();
    assert.equal(who(page), null);
  }));
