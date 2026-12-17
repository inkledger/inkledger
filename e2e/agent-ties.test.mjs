// A coding agent's ties between issues and its watcher changes (api/agent/issueTies.ts), each held as a
// question in the app until the user answers: the card says what changes in the tracker's own words
// (a link's end, the parent before and after, who watches), one approve button named for it. The
// server is read-only toward Jira (as every test server): approving reads the issues from a fake Jira
// Server, then the write itself is refused before it leaves and the card says so; nothing but reads
// reaches the tracker. Then one card in the floating widget, at its size, with its geometry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { atRest, mockNative, privateAddress, settled, withApp } from "./harness.mjs";
import { still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MIN = 60_000;
const OPEN = { id: "1", name: "Aperto", statusCategory: { key: "new" } };

/** A Jira Server, Italian, answering reads only; every other request is counted (none may come). */
async function fakeJira() {
  const writes = [];
  const reads = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET") reads.push(url.pathname);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") {
      writes.push(`${req.method} ${url.pathname}`);
      return send(405, { errorMessages: ["read only"] });
    }
    const path = url.pathname.replace(/^\/rest\/api\/2/, "");
    if (path === "/field") return send(200, [{ id: "customfield_10100", name: "Collegamento Epic", custom: true, schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link" } }]);
    if (path === "/issueLinkType") return send(200, { issueLinkTypes: [{ id: "10000", name: "Blocca", inward: "è bloccato da", outward: "blocca" }] });
    const watchers = /^\/issue\/(DEMO-\d+)\/watchers$/.exec(path);
    if (watchers) return send(200, { watchCount: 0, isWatching: false, watchers: [] });
    const m = /^\/issue\/(DEMO-\d+)$/.exec(path);
    if (m) {
      const key = m[1];
      const links = key === "DEMO-101" ? [{ id: "9", type: { id: "10000", name: "Blocca", inward: "è bloccato da", outward: "blocca" }, outwardIssue: { id: "102", key: "DEMO-102", fields: { summary: "Payment provider outage", status: OPEN } } }] : [];
      return send(200, { id: key.split("-")[1], key, fields: { summary: `Task ${key}`, status: OPEN, project: { key: "DEMO", name: "Demo" }, issuetype: { name: key === "DEMO-110" ? "Epic" : "Task" }, priority: { name: "Media" }, labels: [], components: [], assignee: null, subtasks: [], issuelinks: links } });
    }
    send(404, { errorMessages: [`fake: ${req.method} ${url.pathname}`] });
  });
  await new Promise(resolve => server.listen(0, privateAddress(), resolve));
  return { url: `http://${server.address().address}:${server.address().port}`, writes, reads, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Each tie a coding agent may ask: the card's title, its lines, its approve button. */
const TIES = [
  {
    name: "a link",
    payload: { write: "link", issueKey: "DEMO-101", connectionId: 1, otherKey: "DEMO-102", otherTitle: "Payment provider outage", typeId: "10000", typeName: "Blocca", direction: "inward", label: "è bloccato da", issueTitle: "Checkout fails" },
    title: "Link DEMO-101 and DEMO-102?",
    lines: ["DEMO-101 è bloccato da DEMO-102", "Payment provider outage", "Link type: Blocca"],
    approve: "Link them",
  },
  {
    name: "a link removed",
    payload: { write: "unlink", issueKey: "DEMO-101", connectionId: 1, otherKey: "DEMO-102", otherTitle: "Payment provider outage", linkId: "9", typeId: "10000", label: "blocca", issueTitle: "Checkout fails" },
    title: "Remove the link between DEMO-101 and DEMO-102?",
    lines: ["No longer: DEMO-101 blocca DEMO-102"],
    approve: "Remove the link",
  },
  {
    name: "a parent",
    payload: { write: "parent", issueKey: "DEMO-101", connectionId: 1, parent: "DEMO-110", parentTitle: "Payments epic", from: null, issueTitle: "Checkout fails" },
    title: "Put DEMO-101 under DEMO-110?",
    lines: ["DEMO-101 goes under DEMO-110", "Payments epic", "Now under no issue"],
    approve: "Set the parent",
  },
  {
    name: "a watcher",
    payload: { write: "watcher", issueKey: "DEMO-101", connectionId: 1, action: "add", person: { remoteId: "gbianchi", name: "Giulia Bianchi", handle: "gbianchi" }, issueTitle: "Checkout fails" },
    title: "Add Giulia Bianchi (gbianchi) as a watcher of DEMO-101?",
    lines: ["Giulia Bianchi (gbianchi) will watch DEMO-101: the tracker tells them of its changes."],
    approve: "Add the watcher",
  },
];

/** One write of a coding agent waiting, its key live (or the server ends it as revoked). */
const seedTie = (payload, jiraUrl) => async db => {
  const now = Date.now();
  if (jiraUrl) await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jiraUrl);
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"issues:write\"]', ?) RETURNING id",
    "ties-test-key", now,
  );
  await db.q(
    "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
    `agent-write:${keyId}:tie`, JSON.stringify({ ...payload, agentKeyId: keyId, agentLabel: "Claude Code" }), now - MIN, now - MIN,
  );
};

for (const tie of TIES) {
  test(`${tie.name} asked by an agent: the card says it in the tracker's words, approving reaches the write gate and nothing is written`, async () => {
    const jira = await fakeJira();
    try {
      await withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seedTie(tie.payload, jira.url) }, async ({ page, base }) => {
        await page.goto(base + "/");
        const dialog = page.getByRole("dialog", { name: tie.title });
        await dialog.waitFor();
        for (const line of tie.lines) await dialog.getByText(line, { exact: true }).waitFor();
        await dialog.getByText("Claude Code asks to change this on the tracker, in your name.").waitFor();
        // Nothing to type over: a tie has no text field.
        assert.equal(await dialog.getByRole("textbox").count(), 0, "no text field");
        const readsBefore = jira.reads.length;
        await dialog.getByRole("button", { name: tie.approve, exact: true }).click();
        // Read-only: refused before it leaves, said in the failure's own words; the question is answered.
        await page.getByText(/^The tracker refused it, nothing was written: This server is read-only \(PROVIDERS_READ_ONLY\)/).waitFor();
        await dialog.waitFor({ state: "detached" });
        assert.deepEqual(jira.writes, [], "nothing but reads reached the tracker");
        if (tie.payload.write !== "unlink" && tie.payload.write !== "watcher") assert.ok(jira.reads.length > readsBefore, "the approval read the issues before its write");
      });
    } finally {
      await jira.close();
    }
  });
}

test("a tie in the floating widget: its lines fit at the widget's size, rejected there it is gone", () =>
  withApp({ viewport: { width: 340, height: 440 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seedTie(TIES[0].payload) }, async ({ page, context, base }) => {
    await mockNative(context, { native_info: { version: "0.3.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/widget");
    await page.waitForLoadState("load");
    await atRest(page);
    await page.getByRole("heading", { name: TIES[0].title }).waitFor();
    for (const line of TIES[0].lines) await page.getByText(line, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Link them", exact: true }).waitFor();
    await still(page);
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 340, "nothing overflows the widget sideways");
    const problems = (await page.evaluate(scanGeometry)).map(f => f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
    assert.deepEqual(problems, [], "geometry (§4.5)");
    await page.getByRole("button", { name: "Reject" }).click();
    await page.getByRole("heading", { name: TIES[0].title }).waitFor({ state: "detached" });
    await settled(page);
  }));
