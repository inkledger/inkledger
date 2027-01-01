// Accounts in the browser: a new server's first sign-in, and an invite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answered, dialogInEveryLook, fakeProcedures, start, withApp } from "./harness.mjs";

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
    await db.q("INSERT INTO identity_providers (id, kind, name, created_at) VALUES (1, 'oidc', 'Example Directory', ?)", now);
    await db.q("INSERT INTO scim_tokens (provider_id, token_hash, created_by, created_at) VALUES (1, 'turned-off-token', 2, ?)", now);
    const state = async () => (await db.q("SELECT u.disabled_at IS NOT NULL AS off, k.revoked_at IS NOT NULL AND s.revoked_at IS NOT NULL AS revoked FROM users u JOIN agent_keys k ON k.user_id = u.id JOIN scim_tokens s ON s.created_by = u.id WHERE u.id = 2"))[0];
    const choose = async (name) => {
      await page.getByRole("button", { name: "Actions for Beatrice Longname-Example" }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };

    await page.goto(base + "/settings/users");
    await choose("Turn off…");
    const dialog = page.getByRole("alertdialog", { name: "Turn off Beatrice Longname-Example?" });
    await dialog.waitFor();
    await dialog.getByText("SCIM provisioning from Example Directory stops too", { exact: false }).waitFor();
    await dialogInEveryLook(page, dialog, process.env.ACCOUNTS_SHOT);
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

// A backup doesn't know who was turned off since: the page says who stays off, and asks when the server can't know either.
test("restoring a backup says who stays off; on a server it wasn't made on, it asks who gets back in", () => {
  const dir = mkdtempSync(join(tmpdir(), "ikl-e2e-restore-"));
  const held = join(dir, "users.copy");
  // The real tools run against Postgres (scripts/restore-access.ts); here stand-ins give the accounts and take the SQL.
  const tool = (name, body) => {
    writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    return join(dir, name);
  };
  const env = {
    BACKUP_DIR: dir,
    PG_DUMP_BIN: tool("pg_dump", 'for a in "$@"; do case "$a" in --file=*) echo dump > "${a#--file=}";; esac; done'),
    PG_RESTORE_BIN: tool("pg_restore", 'case "$*" in *--table=users*) echo "COPY public.users (id, username, role, password_hash, disabled_at, created_at) FROM stdin;"; cat "' + held + "\"; echo '\\.';; *) echo '-- the dump';; esac"),
    PSQL_BIN: tool("psql", 'cat > "' + join(dir, "psql.sql") + '"'),
    // One copy off-site, in a repository that answers from here.
    RESTIC_REPOSITORY: join(dir, "repo"),
    RESTIC_PASSWORD: "e2e",
    RESTIC_BIN: tool("restic", 'case "$1" in snapshots) echo \'[{"id":"s1","time":"2026-02-01T02:00:00Z","tags":["inkledger","inkledger-20260201-020000"],"paths":["/stage"]}]\';; dump) echo dump;; esac'),
  };
  writeFileSync(join(dir, "inkledger-20260101-020000.dump"), "dump");
  return withApp({ env, viewport: { width: 390, height: 844 } }, async ({ page, base, db }) => {
    await db.q("INSERT INTO users (id, username, display_name, disabled_at, created_at) VALUES (2, 'bea', 'Beatrice', 5, 20), (3, 'carlo-with-a-rather-long-username', 'Carlo', NULL, 30)");
    const [me] = await db.q("SELECT username, created_at FROM users WHERE id = 1");
    const holds = (shift, role = "admin") =>
      writeFileSync(held, [[1, me.username, role, "then", "\\N", Number(me.created_at) + shift], [2, "bea", "member", "\\N", "\\N", 20 + shift], [3, "carlo-with-a-rather-long-username", "member", "\\N", "\\N", 30 + shift]].map(r => r.join("\t") + "\n").join(""));
    const turnedOff = () => /id IN \(([^)]*)\)/.exec(readFileSync(join(dir, "psql.sql"), "utf8"))?.[1];
    const open = async () => {
      await page.goto(base + "/settings/backup");
      await page.locator("#backup-files").getByRole("listitem").filter({ hasText: "inkledger-20260101-020000.dump" }).getByRole("button", { name: "Restore" }).click();
      return page.getByRole("alertdialog", { name: "Restore this backup?" });
    };
    const restored = async dialog => {
      const done = answered(page, "backup.restore");
      const again = page.waitForEvent("load");
      await dialog.getByRole("button", { name: "Restore" }).click();
      await done;
      await again;
    };

    // Another server's backup: nobody is let in until someone says who, an owner among them.
    holds(1);
    let dialog = await open();
    await dialog.getByRole("group", { name: "Who gets back in?" }).waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Restore" }).isDisabled(), true, "nobody chosen");
    await dialogInEveryLook(page, dialog, process.env.RESTORE_SHOT && process.env.RESTORE_SHOT + "-ask");
    await dialog.getByRole("checkbox", { name: "bea" }).click();
    assert.equal(await dialog.getByRole("button", { name: "Restore" }).isDisabled(), true, "no owner chosen");
    await dialog.getByRole("checkbox", { name: me.username }).click();
    await restored(dialog);
    assert.equal(turnedOff(), "3");

    // This server's own: it says who stays off, and whose password is the old one.
    holds(0);
    dialog = await open();
    await dialog.getByText("These stay off, turned off or deleted since the backup: bea.", { exact: false }).waitFor();
    await dialog.getByText("These have the password they had then: " + me.username, { exact: false }).waitFor();
    await dialogInEveryLook(page, dialog, process.env.RESTORE_SHOT && process.env.RESTORE_SHOT + "-said");
    // Refused (no owner would be on, turned off a moment ago): it says why, and stays open with what it asks.
    holds(0, "member");
    await db.q("INSERT INTO users (id, username, display_name, role, disabled_at, created_at) VALUES (4, 'dora', 'Dora', 'admin', 5, 40)");
    writeFileSync(held, readFileSync(held, "utf8") + ["4", "dora", "admin", "\\N", "\\N", "40"].join("\t") + "\n");
    await dialog.getByRole("button", { name: "Restore" }).click();
    await dialog.getByRole("alert").filter({ hasText: "No owner would be on after this restore" }).waitFor();
    holds(0);
    await restored(dialog);
    assert.equal(turnedOff(), "2");

    // Asked only of who came after the data here: an owner is on already, so nobody has to be let in. A provider off stays off.
    await db.q("INSERT INTO identity_providers (kind, name, disabled_at, created_at) VALUES ('oidc', 'Head office directory', 5, 1)");
    writeFileSync(held, readFileSync(held, "utf8") + ["99", "elio", "member", "\\N", "\\N", "90"].join("\t") + "\n");
    dialog = await open();
    await dialog.getByRole("group", { name: "Who gets back in?" }).waitFor();
    assert.deepEqual(await dialog.getByRole("checkbox").evaluateAll(all => all.map(c => c.closest("label").textContent)), ["elio"]);
    await dialog.getByText("Single sign-on providers that stay off, as now: Head office directory.").waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Restore" }).isEnabled(), true, "nobody has to be chosen");
    await dialogInEveryLook(page, dialog, process.env.RESTORE_SHOT && process.env.RESTORE_SHOT + "-newer");
    await restored(dialog);
    assert.equal(turnedOff(), "2, 99");
    holds(0);

    // A copy off-site: downloaded first, then the same is said of it before anything changes.
    rmSync(join(dir, "psql.sql"));
    const offsite = page.locator("#backup-offsite");
    await offsite.getByRole("radio", { name: "restic" }).click();
    const kept = answered(page, "backup.offsiteUpdate");
    await offsite.getByRole("button", { name: "Save" }).click();
    await kept;
    await page.getByRole("button", { name: "Show the copies" }).click();
    await page.getByRole("listitem").filter({ hasText: "inkledger-20260201-020000.dump" }).getByRole("button", { name: "Restore" }).click();
    const copy = page.getByRole("alertdialog", { name: "Restore this off-site copy?" });
    await dialogInEveryLook(page, copy, process.env.RESTORE_SHOT && process.env.RESTORE_SHOT + "-copy");
    await copy.getByRole("button", { name: "Download" }).click();
    dialog = page.getByRole("alertdialog", { name: "Restore this backup?" });
    await dialog.getByText("These stay off, turned off or deleted since the backup: bea.", { exact: false }).waitFor();
    assert.deepEqual([existsSync(join(dir, "inkledger-20260201-020000.dump")), existsSync(join(dir, "psql.sql"))], [true, false], "here, and nothing restored yet");
    await restored(dialog);
    assert.equal(turnedOff(), "2");
  });
});
