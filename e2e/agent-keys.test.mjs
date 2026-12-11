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

test("agent access: linking is the app's, keys listed, one revoked after asking", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    const me = () => page.request.get(base + "/api/agent/v1/me", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal((await me()).status(), 200, "the key opens before");

    await page.goto(base + "/settings/agents");
    const keys = page.getByRole("region", { name: "Agent keys" });
    await keys.getByText("inkledger app · Studio Mac").waitFor();
    await atRest(page);
    await page.getByText("Link it from the inkledger app on your Mac: open this page there.").waitFor();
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
  withApp({ viewport: { width: 320, height: 720 }, seed }, async ({ page, base }) => {
    await page.goto(base + "/settings/agents");
    await page.getByRole("region", { name: "Agent keys" }).getByText("inkledger app · Studio Mac").waitFor();
    await atRest(page);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
  }));

/**
 * The desktop app on a Mac: agent_link_* answer as the app would. The test sets window.__decline
 * (the user says no) or window.__storeFails (the Keychain refuses); window.__stored keeps what the
 * app was handed.
 */
const desktop = context =>
  context.addInitScript(() => {
    window.__linked = false;
    window.__stored = [];
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          if (cmd === "native_info") return { version: "1.0.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] };
          if (cmd === "agent_link_status") return { supported: true, linked: window.__linked };
          if (cmd === "agent_link_confirm") return window.__decline ? null : "inkledger app · Test Mac";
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
    await page.getByText("Linked: coding agents on this Mac can read your issues", { exact: true }).waitFor();
    await linkGroup.getByRole("status").filter({ hasText: "Linked: coding agents on this Mac can read your issues on this server." }).waitFor();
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

    // Unlinked: the app is told, the page says so.
    await linkGroup.getByRole("button", { name: "Unlink" }).click();
    await page.getByText("Unlinked: its key no longer works").waitFor();
    await linkGroup.getByRole("status").filter({ hasText: "Not linked." }).waitFor();
    assert.equal(await linkGroup.getByRole("button", { name: "Link to coding agents" }).count(), 1);
  }));
