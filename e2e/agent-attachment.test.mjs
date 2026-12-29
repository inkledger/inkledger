// A coding agent's request to attach a file (add_attachment) as the user sees it: a card with the file's name and
// size, and the file itself to look at before answering (shown, or downloaded when the browser can't show it). What
// the file is, who may open it and the upload run in vitest (api/agent/attachment.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, withApp } from "./harness.mjs";

const LONG = "a-very-long-file-name-without-a-single-space-that-has-to-wrap-inside-the-card-".repeat(2) + ".pdf";
const seed = async db => {
  const now = Date.now();
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"issues:write\"]', ?) RETURNING id",
    "attachment-test-key", now,
  );
  const files = [
    { issueKey: "DEMO-101", name: "backup.zip", contentType: "application/zip", size: 1536 },
    { issueKey: "DEMO-102", name: LONG, contentType: "application/pdf", size: 13_000_000 },
  ];
  for (const [i, f] of files.entries()) {
    const at = now - (5 - i) * 60_000;
    await db.q(
      "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
      "agent-write:" + keyId + ":f" + i,
      JSON.stringify({ write: "attachment", connectionId: 1, sha256: "0".repeat(64), issueTitle: "Login fails", ...f, agentKeyId: keyId, agentLabel: "Claude Code" }),
      at, at,
    );
  }
};

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }])
  test(`a file's card names it, lets it be opened and stays inside the page at ${viewport.width} px`, () =>
    withApp({ viewport, seed }, async ({ page, base }) => {
      await page.goto(base + "/");
      await atRest(page);
      // The newest in front: one the browser shows, in a page of its own.
      const pdf = page.getByRole("dialog", { name: "Attach a file to DEMO-102?" });
      await pdf.getByText("12.4 MB", { exact: true }).waitFor();
      const open = pdf.getByRole("link", { name: `Open ${LONG}`, exact: true });
      assert.match(await open.getAttribute("href"), /^\/api\/decisions\/[0-9a-f-]{36}\/file$/);
      assert.equal(await open.getAttribute("target"), "_blank");
      const [card, link, name] = await Promise.all([pdf.boundingBox(), open.boundingBox(), pdf.getByText(LONG, { exact: true }).boundingBox()]);
      assert.ok(card.x >= 0 && card.x + card.width <= viewport.width, "the card stays in the page");
      assert.ok(link.x + link.width <= card.x + card.width, "the link stays in the card");
      assert.ok(name.x + name.width <= link.x, "the name wraps before the link");
      assert.equal(await pdf.getByRole("textbox").count(), 0, "nothing of a file to edit");
      assert.equal(await pdf.getByRole("button", { name: "Attach it", exact: true }).isEnabled(), true);
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "."}/attachment-${viewport.width}.png` });
      await pdf.getByRole("button", { name: "Reject", exact: true }).click();
      await pdf.waitFor({ state: "detached" });

      const zip = page.getByRole("dialog", { name: "Attach a file to DEMO-101?" });
      await zip.getByText("1.5 KB", { exact: true }).waitFor();
      const download = zip.getByRole("link", { name: "Download backup.zip", exact: true });
      assert.match(await download.getAttribute("href"), /\/file\?download=1$/);
      await zip.getByRole("button", { name: "Reject", exact: true }).click();
      await zip.waitFor({ state: "detached" });
    }));
