// A coding agent's request to add a release version (Fix version, set_fix_version) as the user sees it: a card with the
// version's name, editable; the approval itself runs against the tracker (vitest: api/agent/version.test.ts), so here the
// card is checked and rejected. A write this app doesn't know is shown without an approve button.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, withApp } from "./harness.mjs";

const MIN = 60_000;
const seed = async db => {
  const now = Date.now();
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"issues:write\"]', ?) RETURNING id",
    "version-test-key", now,
  );
  const writes = [
    { write: "version", issueKey: "DEMO-101", connectionId: 1, name: "4.12.0", issueTitle: "Login fails" },
    { write: "future-write", issueKey: "DEMO-102", connectionId: 1, issueTitle: "Release notes" },
  ];
  for (const [i, w] of writes.entries()) {
    const at = now - (5 - i) * MIN;
    await db.q(
      "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
      "agent-write:" + keyId + ":v" + i, JSON.stringify({ ...w, agentKeyId: keyId, agentLabel: "Claude Code" }), at, at,
    );
  }
};
const card = (page, title) => page.getByRole("dialog", { name: title });

test("a Fix version's card shows the name to set, editable; rejected it closes. An unknown write can't be approved here", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    await page.goto(base + "/");
    await atRest(page);
    // The unknown write first (the newest is in front): shown, never as a move, only rejectable.
    const u = card(page, "A request on DEMO-102");
    await u.getByText("This app doesn't know this request yet", { exact: false }).waitFor();
    assert.equal(await u.getByRole("button", { name: "Move it", exact: true }).count(), 0, "never shown as a move");
    await u.getByRole("button", { name: "Reject", exact: true }).click();
    await u.waitFor({ state: "detached" });

    const v = card(page, "Set the Fix version on DEMO-101?");
    await v.waitFor();
    const name = v.getByLabel("Version", { exact: true });
    assert.equal(await name.inputValue(), "4.12.0");
    // No tracker behind the demo issues: the versions can't be read, the card says so and still lets it be answered.
    await v.getByText("versions couldn't be read now", { exact: false }).waitFor();
    assert.equal(await v.getByRole("button", { name: "Set it", exact: true }).isEnabled(), true);
    await name.fill("4.12.1");
    assert.equal(await name.inputValue(), "4.12.1");
    await v.getByRole("button", { name: "Reject", exact: true }).click();
    await v.waitFor({ state: "detached" });
  }));
