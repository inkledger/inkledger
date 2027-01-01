// Accounts in the browser: a new server's first sign-in, and an invite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, AXE, fakeProcedures, inLook, start, withApp } from "./harness.mjs";

test("first start: the admin signs in with the default password, must change it, then invites someone who sets their own", () =>
  withApp({ bare: true }, async ({ page, base, context }) => {
    await page.goto(base + "/");
    await page.getByLabel("Username").fill("admin");
    await page.getByLabel("Password").fill("admin");
    await page.getByRole("button", { name: "Sign in" }).click();

    // Nothing else opens until the password is changed.
    await page.getByRole("heading", { name: "Choose a new password" }).waitFor();
    await page.goto(base + "/settings/users");
    await page.getByRole("heading", { name: "Choose a new password" }).waitFor();
    await page.getByLabel("Current password").fill("admin");
    await page.getByLabel("New password").fill("the admin's own password");
    await page.getByRole("button", { name: "Save password" }).click();
    await page.getByRole("heading", { name: "Choose a new password" }).waitFor({ state: "detached" });

    // In: Settings → Users invites Giulia.
    await page.goto(base + "/settings/users");
    await page.getByRole("button", { name: "Invite someone" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Giulia");
    await dialog.getByLabel("Username").fill("giulia");
    await dialog.getByRole("button", { name: "Create and get link" }).click();
    const link = await page.getByRole("textbox", { name: "Invite link for Giulia" }).inputValue();
    assert.match(link, /\/invite\/[\w-]+$/);

    // Giulia, on her own device, opens the link and sets her password.
    const hers = await context.browser().newContext({ locale: "en-US" });
    try {
      const other = await hers.newPage();
      await other.goto(link);
      await other.getByRole("heading", { name: "Welcome, Giulia" }).waitFor();
      await other.getByLabel("Password").fill("giulia's own password");
      await other.getByRole("button", { name: "Set password and sign in" }).click();
      await other.waitForURL(url => new URL(url).pathname === "/");
      // A member: Users isn't hers to manage.
      await other.goto(base + "/settings/users");
      assert.equal(await other.getByRole("button", { name: "Invite someone" }).count(), 0);
      // The link worked once.
      const again = await hers.newPage();
      await again.goto(link);
      await again.getByText("This invite link has expired or was already used").waitFor();
    } finally {
      await hers.close();
    }
  }));

// Add-on modules can be heavy on a computer without a usable GPU (a whole browser froze): none for a new account, the admin gives them one by one.
test("an invite gives no add-on module; the admin grants them one by one", () =>
  withApp({}, async ({ page, base, db }) => {
    const fakeModule = (id, en) => ({ id, version: "1.0.0", product: `inkledger.${id}`, name: { en, it: en }, slots: ["panel-edge"], status: { state: "needs-license" }, entryUrl: null, integrity: null, build: null });
    await fakeProcedures(page, {
      "modules.list": { modules: [fakeModule("kanbunny", "Kanbunny"), fakeModule("bonsai", "Bonsai")], licenses: [], extraKey: false, off: [], canUse: true, granted: [] },
    });
    await page.goto(base + "/settings/users");
    await page.getByRole("button", { name: "Invite someone" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("none for a new account").waitFor();
    for (const name of ["Kanbunny", "Bonsai"]) assert.equal(await dialog.getByRole("checkbox", { name }).isChecked(), false, `${name} off by default`);
    await dialog.getByLabel("Name", { exact: true }).fill("Luca");
    await dialog.getByLabel("Username").fill("luca");
    await dialog.getByRole("checkbox", { name: "Kanbunny" }).check();
    await dialog.getByRole("button", { name: "Create and get link" }).click();
    await page.getByRole("textbox", { name: "Invite link for Luca" }).waitFor();
    const [luca] = await db.q("SELECT permissions, module_grants FROM users WHERE username = 'luca'");
    assert.deepEqual(JSON.parse(luca.permissions), ["useModules"], "a module granted brings the permission to run modules");
    assert.deepEqual(JSON.parse(luca.module_grants), ["kanbunny"], "only the module granted");
  }));

// Names change (a typo at the invite, a new surname): an admin renames another account from its menu, anyone renames themself in Account.
test("an admin renames an account from its menu; anyone renames themself in Account", () =>
  withApp({}, async ({ page, base, db }) => {
    await db.q("INSERT INTO users (id, username, display_name, created_at) VALUES (2, 'lucca', 'Luca Biachi', ?)", Date.now());
    await page.goto(base + "/settings/users");
    await page.getByRole("button", { name: "Actions for Luca Biachi" }).click();
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    let dialog = page.getByRole("dialog");
    // Taken: the username says so and takes the focus.
    await dialog.getByLabel("Username").fill("mrossi");
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.getByText("That username is taken.").waitFor();
    assert.equal(await dialog.getByLabel("Username").evaluate(el => el === document.activeElement), true, "the refused field has the focus");
    // Closing over a change asks first; keep editing keeps it.
    await page.keyboard.press("Escape");
    await page.getByRole("alertdialog").getByRole("button", { name: "Keep editing" }).click();
    await dialog.getByLabel("Name", { exact: true }).fill("Luca Bianchi");
    await dialog.getByLabel("Username").fill("Luca");
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByText("Luca Bianchi", { exact: true }).waitFor();
    assert.deepEqual(await db.q("SELECT username, display_name FROM users WHERE id = 2"), [{ username: "luca", display_name: "Luca Bianchi" }]);

    // Mario renames their own account; the account card shows it at once.
    await page.goto(base + "/settings/account");
    await page.getByRole("button", { name: "Edit…" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Mario Rossini");
    await dialog.getByLabel("Username").fill("mrossini");
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByText("Mario Rossini", { exact: true }).first().waitFor();
    assert.deepEqual(await db.q("SELECT username, display_name FROM users WHERE id = 1"), [{ username: "mrossini", display_name: "Mario Rossini" }]);
  }));

// What opened the account ends for good, so it is asked first; turning on again gives nothing back and asks nothing.
test("turning an account off says what ends with it, and does nothing until it is confirmed", () =>
  withApp({ viewport: { width: 390, height: 844 } }, async ({ page, base, db }) => {
    const now = Date.now();
    await db.q("INSERT INTO users (id, username, display_name, created_at) VALUES (2, 'bea', 'Beatrice Longname-Example', ?)", now);
    await db.q("INSERT INTO agent_keys (user_id, key_hash, label, created_at) VALUES (2, 'turned-off-key', 'inkledger app', ?)", now);
    const state = async () => (await db.q("SELECT u.disabled_at IS NOT NULL AS off, k.revoked_at IS NOT NULL AS revoked FROM users u JOIN agent_keys k ON k.user_id = u.id WHERE u.id = 2"))[0];
    const choose = async (name) => {
      await page.getByRole("button", { name: "Actions for Beatrice Longname-Example" }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };

    await page.goto(base + "/settings/users");
    await choose("Turn off…");
    const dialog = page.getByRole("alertdialog", { name: "Turn off Beatrice Longname-Example?" });
    await dialog.waitFor();
    for (const colorScheme of ["light", "dark"]) {
      await inLook(page, colorScheme);
      const box = await dialog.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box));
      if (process.env.ACCOUNTS_SHOT) await page.screenshot({ path: `${process.env.ACCOUNTS_SHOT}-${colorScheme}.png` });
      await page.evaluate(AXE);
      const bad = await page.evaluate(async () => (await axe.run("[role=alertdialog]")).violations.map(v => v.id));
      assert.deepEqual(bad, [], colorScheme);
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(await state(), { off: false, revoked: false }, "asked, not done");

    await choose("Turn off…");
    const off = answered(page, "users.setDisabled");
    await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
    await off;
    assert.deepEqual(await state(), { off: true, revoked: true });

    await dialog.waitFor({ state: "detached" });
    const on = answered(page, "users.setDisabled");
    await choose("Turn on");
    await on;
    assert.deepEqual(await state(), { off: false, revoked: true }, "on again, its key still revoked");
  }));
