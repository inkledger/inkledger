// The issue page's reads from its tracker travel on their own: one the tracker keeps waiting holds back
// neither the others nor what inkledger reads from its own database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, fakeProcedures, holdRoute, painted, trpcProcs, withApp } from "./harness.mjs";

const LIVE = ["issues.attachments", "issues.comments", "issues.description", "issues.history", "issues.otherFields", "issues.relations", "issues.remoteLinks", "worklogs.team"];
const asks = names => url => new URL(url).pathname.startsWith("/api/trpc/") && trpcProcs(String(url)).some(p => names.includes(p));
const said = text => ({ doc: { v: 1, blocks: [{ t: "p", c: [{ t: "text", v: text }] }] } });
const FAKE = {
  "issues.description": { ...said("What the customer asked for"), text: "What the customer asked for" },
  "issues.comments": [{ id: "1", author: "Anna Bianchi", isMine: false, editable: false, source: "", body: "Tried on staging", ...said("Tried on staging"), created: new Date().toISOString(), edited: false }],
  "issues.history": { events: [], reason: "Moved to review" },
};

test("a slow tracker read holds back only its own section; the changelog is asked last", () =>
  withApp({ seed: db => db.q("UPDATE issues SET jira_updated_at = ? WHERE key = 'DEMO-101'", Date.now() - 3_600_000) }, async ({ page, base }) => {
    await fakeProcedures(page, FAKE);
    const slow = await holdRoute(page, asks(["issues.description", "issues.attachments", "issues.relations"]), { fallback: true });
    const sent = [];
    page.on("request", r => asks(LIVE)(r.url()) && sent.push(...trpcProcs(r.url())));
    await page.goto(`${base}/issues/DEMO-101`);
    await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
    await page.getByText("Tried on staging").first().waitFor();
    assert.equal(await page.getByText("What the customer asked for").count(), 0, "the description still waits");
    assert.ok(!sent.includes("issues.history"), "the changelog waits for the description");
    slow.release();
    await page.getByText("What the customer asked for").first().waitFor();
    await page.getByText("Moved to review").first().waitFor();
  }));

test("a tracker that answers nothing leaves room for the page's own reads", () =>
  withApp({}, async ({ page, base }) => {
    const slow = await holdRoute(page, asks(LIVE), { fallback: true });
    let live = 0;
    page.on("request", r => asks(LIVE)(r.url()) && live++);
    const notes = answered(page, "issueNotes.list");
    const todos = answered(page, "todos.forIssue");
    await page.goto(`${base}/issues/DEMO-101`);
    await Promise.all([notes, todos]);
    await painted(page);
    assert.equal(live, 4, "four tracker reads at a time over HTTP/1.1, the others in line");
    slow.release();
  }));
