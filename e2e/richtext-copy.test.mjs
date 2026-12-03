// Copying a tracker's text keeps every link: a domain not allowed yet is drawn as a button
// that asks first, and the browser's own copy dropped its address (3 links in, 1 out).
import { test } from "node:test";
import assert from "node:assert/strict";
import { start, fakeProcedures } from "./harness.mjs";

const link = (url, label) => ({ t: "link", url, c: [{ t: "text", v: label }] });
const DOC = {
  v: 1,
  blocks: [
    {
      t: "p",
      c: [{ t: "text", v: "See " }, link("https://docs.example.org/spec", "spec"), { t: "text", v: ", " }, link("https://ci.example.net/build/42", "build"), { t: "text", v: " and " }, link("https://wiki.example.com/page", "page"), { t: "text", v: "." }],
    },
  ],
};

test("a selected description is copied with all of its links", async () => {
  const app = await start({});
  try {
    const { page, base } = app;
    await fakeProcedures(page, { "issues.description": { doc: DOC, text: "See spec, build and page." } });
    await page.goto(`${base}/issues/DEMO-101`);
    const para = page.locator("p", { hasText: "See spec, build and page." });
    await para.waitFor();
    // The lock stays: none of these domains is allowed, none opens as a plain link.
    assert.equal(await para.locator("a[href]").count(), 0);
    const copied = await para.evaluate(p => {
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const data = new DataTransfer();
      p.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
      return { html: data.getData("text/html"), text: data.getData("text/plain") };
    });
    assert.deepEqual([...copied.html.matchAll(/<a href="([^"]+)"/g)].map(m => m[1]), ["https://docs.example.org/spec", "https://ci.example.net/build/42", "https://wiki.example.com/page"]);
    assert.equal(copied.text, "See spec (https://docs.example.org/spec), build (https://ci.example.net/build/42) and page (https://wiki.example.com/page).");
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});
