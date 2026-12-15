// Settings › Agent access (docs/work/agent-mcp.md): in a browser the link is the app's to make,
// every key of the account is listed, and revoking one (after asking) stops it at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { answered, atRest, withApp } from "./harness.mjs";

const KEY = "ikl_ag_" + "a".repeat(43);
const hash = key => createHash("sha256").update(key).digest("hex");
const seed = async db => {
  await db.q("INSERT INTO agent_keys (user_id, key_hash, label, created_at, last_used_at) VALUES (1, ?, 'inkledger app · Studio Mac', ?, ?)", hash(KEY), Date.now() - 86_400_000, Date.now());
  await db.q("INSERT INTO agent_keys (user_id, key_hash, label, created_at, revoked_at) VALUES (1, ?, 'inkledger app · Old Mac', 1, ?)", hash("ikl_ag_" + "b".repeat(43)), Date.now() - 3_600_000);
};
/** And a key allowed to write, with a long label: its scope shows beside Revoke. */
const seedWrite = async db => {
  await seed(db);
  await db.q("INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · A rather long computer name for a phone', '[\"read\",\"work:write\"]', ?)", hash("ikl_ag_" + "c".repeat(43)), Date.now());
};

test("agent access: linking is the app's, keys listed, one revoked after asking", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    const me = () => page.request.get(base + "/api/agent/v1/me", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal((await me()).status(), 200, "the key opens before");

    await page.goto(base + "/settings/agents");
    const keys = page.getByRole("region", { name: "Agent keys" });
    await keys.getByText("inkledger app · Studio Mac").waitFor();
    await atRest(page);
    await page.getByText("Link it from the inkledger app on your computer: open this page there.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Link to coding agents" }).count(), 0, "no link button in a browser");
    await keys.getByText("Revoked", { exact: true }).waitFor();

    await keys.getByRole("button", { name: "Revoke" }).click();
    const ask = page.getByRole("alertdialog", { name: "Revoke this key?" });
    await ask.getByText(/inkledger app · Studio Mac/).waitFor();
    const revoked = answered(page, "agentKeys.revoke");
    await ask.getByRole("button", { name: "Revoke" }).click();
    await revoked;
    await page.getByText("Key revoked").waitFor();
    await atRest(page);
    assert.equal(await keys.getByRole("button", { name: "Revoke" }).count(), 0, "no live key left");
    assert.equal(await keys.getByText("Revoked", { exact: true }).count(), 2);
    assert.equal((await me()).status(), 401, "the key stops at once");
  }));

test("agent access at 320 px: the rows fit", () =>
  withApp({ viewport: { width: 320, height: 720 }, seed: seedWrite }, async ({ page, base }) => {
    await page.goto(base + "/settings/agents");
    await page.getByRole("region", { name: "Agent keys" }).getByText("inkledger app · Studio Mac").waitFor();
    await page.getByRole("region", { name: "Agent keys" }).getByText("Reads, writes plans", { exact: true }).waitFor();
    await atRest(page);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
  }));

/**
 * The desktop app on a Mac: agent_link_* answer as the app would. The test sets window.__decline
 * (the user says no), window.__write (they allow writing too), window.__timers (and tracking time) or window.__storeFails (the Keychain
 * refuses); window.__stored keeps what the app was handed.
 */
const desktop = context =>
  context.addInitScript(() => {
    window.__linked = false;
    window.__stored = [];
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          if (cmd === "native_info") return { version: "1.0.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] };
          if (cmd === "agent_link_status") return { supported: true, linked: window.__linked, write: window.__linked && !!window.__write };
          // An app from before scopes answers the label alone; one with them, the label and the scopes chosen.
          if (cmd === "agent_link_confirm")
            return window.__decline
              ? null
              : window.__write
                ? { label: "inkledger app · Test Mac", scopes: window.__timers ? ["read", "work:write", "timer:write"] : ["read", "work:write"] }
                : "inkledger app · Test Mac";
          if (cmd === "agent_link_store") {
            // As Tauri does: the command's text, not an Error.
            if (window.__storeFails) throw "The Keychain refused the key";
            window.__stored.push(args.key);
            window.__linked = true;
            return null;
          }
          if (cmd === "agent_unlink") return void (window.__linked = false);
          return undefined;
        },
      },
      event: { listen: async () => () => {} },
    };
  });

test("agent access in the app: declined, a key the app couldn't keep is revoked, linked, unlinked", () =>
  withApp({ viewport: { width: 1280, height: 800 } }, async ({ page, base, context, db }) => {
    await desktop(context);
    const live = async () => (await db.q("SELECT label FROM agent_keys WHERE revoked_at IS NULL")).map(r => r.label);
    await page.goto(base + "/settings/agents");
    const linkGroup = page.getByRole("region", { name: "This server and your coding agent" });
    await linkGroup.getByRole("status").filter({ hasText: "Not linked." }).waitFor();
    await atRest(page);
    const link = linkGroup.getByRole("button", { name: "Link to coding agents" });

    // The user says no in the native dialog: no key is made.
    await page.evaluate(() => (window.__decline = true));
    await link.click();
    await atRest(page);
    assert.deepEqual(await live(), [], "no key when declined");

    // The app can't keep the key: the page revokes it at once.
    await page.evaluate(() => ((window.__decline = false), (window.__storeFails = true)));
    const undone = answered(page, "agentKeys.revoke");
    await link.click();
    await undone;
    await page.getByText("The Keychain refused the key").waitFor();
    await atRest(page);
    assert.deepEqual(await live(), [], "the orphan key was revoked");
    assert.equal((await db.q("SELECT count(*)::int AS n FROM agent_keys")).at(0).n, 1);

    // Linked: the app got the very key the server made.
    await page.evaluate(() => (window.__storeFails = false));
    await link.click();
    await page.getByText("Linked: coding agents on this computer can read your issues", { exact: true }).waitFor();
    await linkGroup.getByRole("status").filter({ hasText: "Linked: coding agents on this computer can read your issues on this server." }).waitFor();
    await atRest(page);
    assert.deepEqual(await live(), ["inkledger app · Test Mac"]);
    const [stored] = await page.evaluate(() => window.__stored);
    const me = await page.request.get(base + "/api/agent/v1/me", { headers: { authorization: `Bearer ${stored}` } });
    assert.equal(me.status(), 200, "the stored key opens the agent API");
    // The orphan of the failed attempt stays listed as revoked, beside the live one.
    const keys = page.getByRole("region", { name: "Agent keys" });
    await keys.getByRole("button", { name: "Revoke" }).waitFor();
    assert.equal(await keys.getByText("inkledger app · Test Mac").count(), 2);
    assert.equal(await keys.getByText("Revoked", { exact: true }).count(), 1);
    await keys.getByText("Read only", { exact: true }).waitFor();

    // Linked again, writing allowed this time: the new key replaces the old one.
    await page.evaluate(() => (window.__write = true));
    const remade = answered(page, "agentKeys.create");
    await linkGroup.getByRole("button", { name: "Link again" }).click();
    await remade;
    await linkGroup.getByRole("status").filter({ hasText: "save plans and resolutions" }).waitFor();
    await atRest(page);
    const scopes = await db.q("SELECT scopes FROM agent_keys WHERE revoked_at IS NULL");
    assert.deepEqual(scopes.map(r => JSON.parse(r.scopes)), [["read", "work:write"]], "one live key, writing allowed");
    await keys.getByText("Reads, writes plans", { exact: true }).waitFor();
    assert.equal(await keys.getByText("Revoked", { exact: true }).count(), 2, "the read-only key was revoked");
    const [, rewritten] = await page.evaluate(() => window.__stored);
    const meNow = await page.request.get(base + "/api/agent/v1/me", { headers: { authorization: `Bearer ${rewritten}` } });
    assert.deepEqual((await meNow.json()).scopes, ["read", "work:write"]);
    assert.equal(await keys.getByText("Track time", { exact: true }).count(), 0, "no time tracking asked yet");

    // Linked again, time tracking allowed too: the key carries timer:write and says so beside Revoke.
    await page.evaluate(() => (window.__timers = true));
    const timed = answered(page, "agentKeys.create");
    await linkGroup.getByRole("button", { name: "Link again" }).click();
    await timed;
    await keys.getByText("Track time", { exact: true }).waitFor();
    await atRest(page);
    const timerScopes = await db.q("SELECT scopes FROM agent_keys WHERE revoked_at IS NULL");
    assert.deepEqual(timerScopes.map(r => JSON.parse(r.scopes)), [["read", "work:write", "timer:write"]], "one live key, time tracking allowed");
    const [, , timedKey] = await page.evaluate(() => window.__stored);
    const meTimed = await page.request.get(base + "/api/agent/v1/me", { headers: { authorization: `Bearer ${timedKey}` } });
    assert.deepEqual((await meTimed.json()).scopes, ["read", "work:write", "timer:write"]);

    // Unlinked: the app is told, the page says so.
    await linkGroup.getByRole("button", { name: "Unlink" }).click();
    await page.getByText("Unlinked: its key no longer works").waitFor();
    await linkGroup.getByRole("status").filter({ hasText: "Not linked." }).waitFor();
    assert.equal(await linkGroup.getByRole("button", { name: "Link to coding agents" }).count(), 1);
  }));
