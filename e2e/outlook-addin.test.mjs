// The Outlook add-in's task pane, with Office.js played by a stub (Outlook is
// not here): the key asked once, the open mail pinned to an issue and a TODO,
// where it is pinned shown, the pinned pane following the mail selected, a
// revoked key asking again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { apiIdle, start, until } from "./harness.mjs";

const KEY = "ikl_ol_" + "k".repeat(43);

/** Office.js as the pane uses it: one mail open, roaming settings, ItemChanged. */
const OFFICE = `
  const mail = (n, subject) => ({
    itemId: "AAMkAGI2T/EST+" + n + "AAA=",
    subject,
    from: { displayName: "Giulia Rossi", emailAddress: "giulia@example.com" },
    dateTimeCreated: new Date("2026-10-27T09:00:00Z"),
    internetMessageId: "<mail-" + n + "@example.com>",
    // Mailbox 1.14: the whole message, as a copy needs it.
    getAsFileAsync: done => done({ status: "succeeded", value: btoa([
      "From: Giulia Rossi <giulia@example.com>",
      "Subject: " + subject,
      "Message-ID: <mail-" + n + "@example.com>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Numbers for " + subject + ".",
    ].join("\\r\\n")) }),
  });
  const stored = JSON.parse(sessionStorage.getItem("roaming") || "{}");
  window.__mail = mail;
  window.Office = {
    context: {
      displayLanguage: "en-US",
      // An Outlook too old for getAsFileAsync when the test says so.
      requirements: { isSetSupported: (name, version) => !(name === "Mailbox" && version === "1.14" && sessionStorage.getItem("mailbox1.14") === "no") },
      roamingSettings: {
        get: k => stored[k],
        set: (k, v) => { stored[k] = v; },
        saveAsync: done => { sessionStorage.setItem("roaming", JSON.stringify(stored)); done(); },
      },
      mailbox: {
        item: mail(1, "Budget 2027"),
        convertToRestId: id => id.replace(/\\//g, "-").replace(/\\+/g, "_"),
        addHandlerAsync: (type, handler) => { window.__itemChanged = handler; },
      },
    },
    MailboxEnums: { RestVersion: { v2_0: "v2.0" } },
    EventType: { ItemChanged: "olkItemSelectedChanged" },
    onReady: ready => Promise.resolve().then(ready),
  };
`;

/** Nothing drawn past the pane's right edge (Outlook's panes are narrow: nothing may need a sideways scroll). */
async function fitsWidth(page) {
  const over = await page.evaluate(() =>
    [...document.querySelectorAll("#root *")]
      .filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > window.innerWidth + 0.5)
      .map(el => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`),
  );
  assert.deepEqual(over, [], "elements past the pane's width");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
}

test("the task pane: key once, pin to an issue and a TODO, where it is pinned, the next mail, a revoked key", async () => {
  const app = await start({ viewport: { width: 320, height: 800 } });
  try {
    const { page, base, db } = app;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    await page.route("https://appsforoffice.microsoft.com/**", r => r.fulfill({ body: OFFICE, contentType: "text/javascript" }));
    // Add-ins installed from the first manifest still open the pane.
    await page.goto(base + "/api/outlook/taskpane.html");
    assert.equal(new URL(page.url()).pathname, "/outlook.html");

    // Asked once; a text that is not a key is refused before any call.
    const key = page.getByLabel("Add-in key");
    await key.fill("hello");
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText(/That is not an add-in key/).waitFor();
    await db.q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (1, ?, 1)", createHash("sha256").update(KEY).digest("hex"));
    await key.fill(KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Budget 2027", { exact: true }).waitFor();
    await page.getByText(/^Giulia Rossi · /).waitFor();
    await page.getByText(/^Pin this pane/).waitFor();
    // A long issue title and key never widen the pane.
    await db.q("UPDATE issues SET summary = ? WHERE key = 'SHOP-7'", "A very long title ".repeat(12));
    await page.getByRole("searchbox", { name: "Search an issue (key or words)" }).fill("very long title");
    await page.getByRole("button", { name: /SHOP-7/ }).waitFor();
    await fitsWidth(page);

    // To an issue, searched: the pane then says where the mail is.
    await page.getByRole("searchbox", { name: "Search an issue (key or words)" }).fill("number 3");
    await page.getByRole("button", { name: /DEMO-103/ }).click();
    await page.getByText("Pinned to DEMO-103").waitFor();
    await page.getByText("Pinned already: DEMO-103").waitFor();
    await page.getByRole("button", { name: /DEMO-103/, pressed: true }).waitFor();

    // A TODO about it, due tomorrow.
    await page.getByRole("combobox", { name: "When" }).click();
    await page.getByRole("option", { name: "Tomorrow" }).click();
    await page.getByRole("button", { name: "Add TODO" }).click();
    await page.getByText("Pinned already: DEMO-103 · TODO “Budget 2027”").waitFor();
    const tomorrow = await page.evaluate(() => {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      return d.toLocaleDateString("sv-SE");
    });
    assert.deepEqual(await db.q("SELECT text, due_on FROM todos"), [{ text: "Budget 2027", due_on: tomorrow }]);

    // On a new board, named here: then it is the board chosen.
    await page.getByRole("combobox", { name: "Which board" }).click();
    await page.getByRole("option", { name: "New board…" }).click();
    await page.getByRole("textbox", { name: "Name of the new board" }).fill("Mails");
    await fitsWidth(page);
    await page.getByRole("button", { name: "Pin here" }).click();
    await page.getByText("On the board Mails").waitFor();
    await page.getByRole("combobox", { name: "Which board" }).filter({ hasText: "Mails" }).waitFor();
    assert.deepEqual(await db.q("SELECT b.name FROM pinboard_notes n JOIN pinboards b ON b.id = n.board_id WHERE n.mail_id IS NOT NULL"), [{ name: "Mails" }]);
    const [m] = await db.q("SELECT subject, source, internet_message_id, web_link FROM mails");
    assert.deepEqual(m, {
      subject: "Budget 2027",
      source: "addin",
      internet_message_id: "mail-1@example.com",
      web_link: `https://outlook.office.com/mail/deeplink/read/${encodeURIComponent("AAMkAGI2T-EST_1AAA=")}`,
    });

    // Pinned pane, another mail selected: it follows, nothing pinned for that one yet; the pin tip goes.
    await page.evaluate(() => {
      window.Office.context.mailbox.item = window.__mail(2, "Kick-off notes");
      window.__itemChanged({ type: "olkItemSelectedChanged" });
    });
    await page.getByText("Kick-off notes", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("pinned-already").count(), 0);
    assert.equal(await page.getByText(/^Pin this pane/).count(), 0);
    // Its link copied: Markdown to the mail, and the mail kept in inkledger.
    await page.getByRole("button", { name: "Copy link" }).click();
    await page.getByText(/^Link copied/).waitFor();
    assert.equal(await page.locator("#clip").inputValue(), `[✉ Kick-off notes](https://outlook.office.com/mail/deeplink/read/${encodeURIComponent("AAMkAGI2T-EST_2AAA=")})`);
    await until(async () => (await db.q("SELECT count(*)::int AS n FROM mails"))[0].n, n => n >= 2, { timeout: 5_000 });
    assert.deepEqual(await db.q("SELECT subject FROM mails ORDER BY id"), [{ subject: "Budget 2027" }, { subject: "Kick-off notes" }]);

    // No mail selected (several, or none): nothing to pin.
    await page.evaluate(() => {
      window.Office.context.mailbox.item = null;
      window.__itemChanged({ type: "olkItemSelectedChanged" });
    });
    await page.getByText("Open a mail to pin it.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Copy link" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Add TODO" }).count(), 0);

    // A wider pane uses its width, still nothing past it.
    await page.setViewportSize({ width: 480, height: 800 });
    await fitsWidth(page);

    // The key revoked in Settings: asked again, saying why.
    await db.q("DELETE FROM mail_addin_keys");
    await page.reload();
    await page.getByLabel("Add-in key").waitFor();
    await page.getByText(/This add-in key is not valid any more/).waitFor();
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});

test("the pane's own bucket: chosen there, it narrows the issues and stays after a reload, whatever the app's devices show", async () => {
  const app = await start({ viewport: { width: 320, height: 800 } });
  try {
    const { page, base, db } = app;
    await page.route("https://appsforoffice.microsoft.com/**", r => r.fulfill({ body: OFFICE, contentType: "text/javascript" }));
    await db.q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (1, ?, 1)", createHash("sha256").update(KEY).digest("hex"));
    const [{ id: bucket }] = await db.q("INSERT INTO buckets (user_id, name, position, query, created_at) VALUES (1, 'Shop', 0, 'project:SHOP', 1) RETURNING id");
    await db.q("INSERT INTO bucket_sources (bucket_id, connection_id) VALUES (?, 1)", bucket);
    await page.goto(base + "/outlook.html");
    await page.getByLabel("Add-in key").fill(KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Budget 2027", { exact: true }).waitFor();

    const search = page.getByRole("searchbox", { name: "Search an issue (key or words)" });
    await search.fill("test");
    await page.getByRole("button", { name: /DEMO-/ }).first().waitFor();

    const choice = page.getByRole("combobox", { name: "Bucket" });
    await choice.filter({ hasText: "All buckets" }).waitFor();
    await choice.click();
    await page.getByRole("option", { name: "Shop" }).click();
    await page.getByRole("button", { name: /SHOP-7/ }).waitFor();
    assert.equal(await page.getByRole("button", { name: /DEMO-/ }).count(), 0, "only the bucket's issues");
    await fitsWidth(page);

    // Kept for the pane (its device id roams with the mailbox), not for the app's other devices.
    await page.reload();
    await page.getByRole("combobox", { name: "Bucket" }).filter({ hasText: "Shop" }).waitFor();
    const devices = await db.q("SELECT device_id, bucket_id FROM device_prefs");
    assert.equal(devices.length, 1);
    assert.match(devices[0].device_id, /^outlook-[0-9a-f]{32}$/);
    assert.equal(devices[0].bucket_id, bucket);

    // Back to everything.
    await page.getByRole("combobox", { name: "Bucket" }).click();
    await page.getByRole("option", { name: "All buckets" }).click();
    await page.getByRole("searchbox", { name: "Search an issue (key or words)" }).fill("test");
    await page.getByRole("button", { name: /DEMO-/ }).first().waitFor();
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});

test("a pin made before the pane knows the copy setting still sends the copy", async () => {
  const app = await start({
    viewport: { width: 320, height: 800 },
    seed: async db => {
      await db.q("INSERT INTO settings (user_id, mail_copies, mail_copies_consent_at) VALUES (1, 'body', 1) ON CONFLICT (user_id) DO UPDATE SET mail_copies = 'body', mail_copies_consent_at = 1");
      await db.q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (1, ?, 1)", createHash("sha256").update(KEY).digest("hex"));
    },
  });
  try {
    const { page, base, db } = app;
    await page.route("https://appsforoffice.microsoft.com/**", r => r.fulfill({ body: OFFICE, contentType: "text/javascript" }));
    // The first "me" checks the key; the pane's own one (the copy setting) waits until the pin is made.
    let calls = 0;
    let release = () => {};
    const held = new Promise(resolve => (release = resolve));
    await page.route("**/api/outlook/me", async route => {
      if (++calls > 1) await held;
      await route.continue();
    });
    await page.goto(base + "/outlook.html");
    await page.getByLabel("Add-in key").fill(KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Budget 2027", { exact: true }).waitFor();
    const pinned = page.waitForResponse(response => response.url().includes("/api/outlook/pin"));
    await page.getByRole("button", { name: "Add TODO" }).click();
    await pinned;
    release();
    await until(() => db.q("SELECT 1 FROM mail_copies"), rows => rows.length > 0, { timeout: 5_000 });
    assert.deepEqual(await db.q("SELECT c.source, c.mode FROM mail_copies c"), [{ source: "addin", mode: "body" }]);
  } finally {
    await app.stop();
  }
});

test("a pin's copy is of the mail pinned, even when the pane moved on before the setting came", async () => {
  const app = await start({
    viewport: { width: 320, height: 800 },
    seed: async db => {
      await db.q("INSERT INTO settings (user_id, mail_copies, mail_copies_consent_at) VALUES (1, 'body', 1) ON CONFLICT (user_id) DO UPDATE SET mail_copies = 'body', mail_copies_consent_at = 1");
      await db.q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (1, ?, 1)", createHash("sha256").update(KEY).digest("hex"));
    },
  });
  try {
    const { page, base } = app;
    await page.route("https://appsforoffice.microsoft.com/**", r => r.fulfill({ body: OFFICE, contentType: "text/javascript" }));
    let calls = 0;
    let release = () => {};
    const held = new Promise(resolve => (release = resolve));
    await page.route("**/api/outlook/me", async route => {
      if (++calls > 1) await held;
      await route.continue();
    });
    const copied = [];
    await page.route("**/api/outlook/copy", async route => {
      copied.push(Buffer.from(JSON.parse(route.request().postData() ?? "{}").eml ?? "", "base64").toString("utf8"));
      await route.continue();
    });
    await page.goto(base + "/outlook.html");
    await page.getByLabel("Add-in key").fill(KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Budget 2027", { exact: true }).waitFor();
    const pinned = page.waitForResponse(response => response.url().includes("/api/outlook/pin"));
    await page.getByRole("button", { name: "Add TODO" }).click();
    await pinned;
    // The pinned pane follows the next mail while the copy setting is still on its way.
    await page.evaluate(() => {
      window.Office.context.mailbox.item = window.__mail(2, "Kick-off notes");
      window.__itemChanged({ type: "olkItemSelectedChanged" });
    });
    await page.getByText("Kick-off notes", { exact: true }).waitFor();
    // The buttons answer at once: the pin is done, the copy does not hold them.
    assert.equal(await page.getByRole("button", { name: "Add TODO" }).isDisabled(), false);
    const settled = page.waitForResponse(response => response.url().includes("/api/outlook/me"));
    release();
    await settled;
    // The pane's decision, as it shows it: Outlook can no longer read the pinned mail, the server makes its copy.
    await page.getByTestId("copy-unsupported").waitFor();
    await apiIdle(page);
    assert.deepEqual(copied, [], "no copy sent from the pane");
    assert.equal(copied.some(eml => eml.includes("Kick-off notes")), false, "never the next mail's file under the pinned one");
  } finally {
    await app.stop();
  }
});

test("the pane sends the copy where Outlook can", async () => {
  const app = await start({
    viewport: { width: 320, height: 800 },
    seed: async db => {
      await db.q("INSERT INTO settings (user_id, mail_copies, mail_copies_consent_at) VALUES (1, 'body', 1) ON CONFLICT (user_id) DO UPDATE SET mail_copies = 'body', mail_copies_consent_at = 1");
      await db.q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (1, ?, 1)", createHash("sha256").update(KEY).digest("hex"));
    },
  });
  try {
    const { page, base, db } = app;
    await page.route("https://appsforoffice.microsoft.com/**", r => r.fulfill({ body: OFFICE, contentType: "text/javascript" }));
    await page.goto(base + "/outlook.html");
    await page.getByLabel("Add-in key").fill(KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Budget 2027", { exact: true }).waitFor();
    // Outlook with Mailbox 1.14: pinned, then its copy sent by the pane, kept as the add-in's.
    await page.getByRole("button", { name: "Add TODO" }).click();
    await page.getByText(/Pinned already: TODO/).waitFor();
    await until(() => db.q("SELECT 1 FROM mail_copies"), rows => rows.length > 0, { timeout: 5_000 });
    assert.deepEqual(await db.q("SELECT c.source, c.mode, m.subject FROM mail_copies c JOIN mails m ON m.id = c.mail_id"), [{ source: "addin", mode: "body", subject: "Budget 2027" }]);
    assert.equal(await page.getByTestId("copy-unsupported").count(), 0);
    // An older Outlook: no copy from here, and the pane says how to get one.
    await page.evaluate(() => sessionStorage.setItem("mailbox1.14", "no"));
    await page.reload();
    await page.getByText("Budget 2027", { exact: true }).waitFor();
    await db.q("DELETE FROM mail_copies");
    await page.getByRole("button", { name: "Add TODO" }).click();
    await page.getByTestId("copy-unsupported").getByText("This Outlook can't send the copy: sign in to the mailbox in inkledger and the server will make it.").waitFor();
    assert.deepEqual(await db.q("SELECT count(*)::int AS n FROM mail_copies"), [{ n: 0 }]);
    await fitsWidth(page);
  } finally {
    await app.stop();
  }
});

