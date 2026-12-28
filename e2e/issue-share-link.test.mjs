// "Copy link" on an issue gives a link for a colleague: the same issue on their own connection to the tracker,
// after signing in too; someone without that tracker is told which one to link. The address copied from the
// browser, which names the sender's connection, opens as well.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { atRest, until, untilLive, withApp } from "./harness.mjs";

const hash = c => createHash("sha256").update(c).digest("hex");

const PASSWORD = "a-shared-link-1";
/** As api/lib/password.ts keeps one. */
const passwordHash = () => {
  const salt = randomBytes(16);
  return ["scrypt", 16384, 8, 1, salt.toString("base64url"), scryptSync(PASSWORD, salt, 32, { N: 16384, r: 8, p: 1 }).toString("base64url")].join("$");
};

/** Giulia holds DEMO-101 on her own connection (5) to Mario's Jira; Luca has no tracker. */
const seed = cookies => async db => {
  const now = Date.now();
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gbianchi', 'member', 'gbianchi', 'Giulia Bianchi', ?), (3, 'lverdi', 'member', 'lverdi', 'Luca Verdi', ?)", now, now);
  await db.q("UPDATE users SET password_hash = ? WHERE id = 2", passwordHash());
  for (const [id, cookie] of [[2, cookies.giulia], [3, cookies.luca]]) await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", hash(cookie), id, now + 86_400_000, now);
  await db.q("INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT 5, 2, 'jira', base_url, 'gbianchi', 'Giulia', options, encrypted_secret, ? FROM connections WHERE id = 1", now);
  await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (2, ?, ?)", now, now);
  await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (5, 'issues', ?, ?)", now, now);
  await db.q(
    `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, url, synced_at)
     SELECT 2, 5, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, url, ? FROM issues WHERE user_id = 1 AND key = 'DEMO-101'`,
    now,
  );
};

test("an issue's link opens it for a colleague, on their own connection", { timeout: 300_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seed(cookies) }, async ({ page, context, base, errors }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const as = async cookie => {
      const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 }, serviceWorkers: "block" });
      await ctx.addCookies([{ name: `ikl_session_${new URL(base).port}`, value: cookie, url: base }]);
      const p = await ctx.newPage();
      p.on("pageerror", e => errors.push(String(e)));
      return p;
    };

    // The issue's menu, and a row's in the list: the same link, naming no connection of Mario's.
    const expected = `${base}/issues/DEMO-101?on=jira.example.it&id=DEMO-101`;
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    await page.goto(base + "/issues/1/DEMO-101");
    await atRest(page);
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    assert.equal(await until(copied, v => v === expected), expected);

    const giulia = await as(cookies.giulia);
    await giulia.goto(expected);
    await untilLive(giulia);
    await giulia.waitForURL(/\/issues\/5\/DEMO-101/);
    await giulia.getByRole("heading", { level: 1, name: "Test task number 1" }).waitFor();

    // Mario's own address, as his browser shows it.
    await giulia.goto(`${base}/issues/1/DEMO-101?k=DEMO-101`);
    await untilLive(giulia);
    await giulia.waitForURL(/\/issues\/5\/DEMO-101/);
    await giulia.getByRole("heading", { level: 1, name: "Test task number 1" }).waitFor();

    // Signed out: the link is kept through the sign-in.
    await giulia.context().clearCookies();
    await giulia.goto(expected);
    await untilLive(giulia);
    await giulia.waitForURL(/\/login/);
    await giulia.getByLabel("Username").fill("gbianchi");
    await giulia.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await giulia.getByRole("button", { name: "Sign in", exact: true }).click();
    await giulia.waitForURL(/\/issues\/5\/DEMO-101/);

    const luca = await as(cookies.luca);
    await luca.goto(expected);
    await untilLive(luca);
    await luca.getByText("DEMO-101 is on jira.example.it, which you haven't linked").waitFor();
    await luca.getByRole("main").getByRole("link", { name: "Link a tracker" }).click();
    await luca.waitForURL(/\/settings\/connections/);

    await page.goto(base + "/issues");
    await atRest(page);
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await page.getByRole("button", { name: "More actions on DEMO-101" }).first().click();
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    assert.equal(await until(copied, v => v === expected), expected);
    assert.deepEqual(errors, []);
  });
});
