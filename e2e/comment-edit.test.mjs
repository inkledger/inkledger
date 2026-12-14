// My own comment on an issue is edited in place: only mine shows Edit, the editor opens with the text as the
// tracker keeps it (Jira Server's wiki markup), Esc leaves it as it was. Saving on a read-only server is
// refused before anything leaves, and the editor keeps what I wrote (nothing lost).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { withApp } from "./harness.mjs";

/** This machine's private address: the app never lets a tracker resolve to loopback (api/lib/security.ts). */
function privateAddress() {
  const found = Object.values(networkInterfaces())
    .flat()
    .find(a => a && a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address));
  assert.ok(found, "a private IPv4 address on this machine");
  return found.address;
}

/** A Jira Server with DEMO-101 and two comments on it: Mario's (the harness's account) and Anna's. */
async function fakeJira() {
  const host = privateAddress();
  const writes = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") writes.push(`${req.method} ${url.pathname}`);
    if (url.pathname.endsWith("/issue/DEMO-101"))
      return send({
        id: "DEMO-101",
        key: "DEMO-101",
        fields: {
          summary: "Test task number 1",
          description: "The export must carry the VAT column.",
          status: { id: "1", name: "To Do", statusCategory: { key: "new" } },
          project: { key: "DEMO", name: "Project" },
          issuetype: { name: "Task" },
          priority: { name: "Medium" },
          labels: [],
          components: [],
          assignee: null,
          updated: "2026-11-20T09:00:00.000+0000",
          created: "2026-11-01T09:00:00.000+0000",
        },
      });
    if (url.pathname.endsWith("/issue/DEMO-101/comment"))
      return send({
        startAt: 0,
        total: 2,
        comments: [
          { id: "900", author: { name: "anna", displayName: "Anna Analyst" }, created: "2026-11-20T09:00:00.000+0000", body: "The totals exclude VAT." },
          { id: "901", author: { name: "mrossi", displayName: "Mario Rossi" }, created: "2026-11-20T10:00:00.000+0000", body: "Fix *the* totals first." },
        ],
      });
    send({ errorMessages: [`fake: ${req.method} ${url.pathname}`] }, 404);
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  return { url: `http://${host}:${server.address().port}`, writes, close: () => new Promise(resolve => server.close(resolve)) };
}

test("my comment is edited in place; only mine can be; a refused save keeps what I wrote", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base }) => {
      await page.goto(base + "/issues/DEMO-101");
      const mine = page.locator("#comment-901");
      const anna = page.locator("#comment-900");
      await mine.scrollIntoViewIfNeeded();
      await mine.getByText("the").first().waitFor();
      const edit = mine.getByRole("button", { name: "Edit your comment" });
      await edit.waitFor();
      assert.equal(await anna.getByRole("button", { name: "Edit your comment" }).count(), 0, "someone else's comment has no Edit");

      // Opened with the text as Jira keeps it; Esc leaves it untouched.
      await edit.click();
      const field = mine.getByRole("textbox", { name: "Your comment" });
      assert.equal(await field.inputValue(), "Fix *the* totals first.");
      await page.waitForFunction(el => document.activeElement === el, await field.elementHandle());
      const save = mine.getByRole("button", { name: "Save" });
      assert.equal(await save.isDisabled(), true, "nothing changed: nothing to save");
      await page.keyboard.press("Escape");
      await field.waitFor({ state: "detached" });
      await mine.getByText("first.").waitFor();

      // Changed and saved: this server is read-only, so refused before it leaves; the editor keeps my words.
      await edit.click();
      await field.fill("Fix *the* totals first, then the VAT.");
      await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
      await page.locator('[data-sonner-toast][data-type="error"]').first().waitFor();
      assert.equal(await field.inputValue(), "Fix *the* totals first, then the VAT.");
      assert.equal(await save.isDisabled(), false, "it can be saved again");
      assert.deepEqual(jira.writes, [], "nothing written to the tracker");
    });
  } finally {
    await jira.close();
  }
});
