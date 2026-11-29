// What the layout workspace promises outside its Studio: nothing for who never customized,
// no layout swapped under a user's typing, no last write wins, and files that cannot elevate
// themselves. Each test is a regression of a defect found on 1 Nov (docs/work/flowmap-consolidation.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { apiIdle, painted, until, withApp, trpcProcs, untilLive } from "./harness.mjs";
import { closeOverlay, collectionSwitch, updatePeriods, workspaceMore } from "./workspace-helpers.mjs";

/**
 * The page at rest: what it sent has its answer (the code it loads too), and a frame later it sends
 * nothing new (rounds until then), nothing says busy, its animations are done and drawn, its fonts in.
 */
async function atRest(page) {
  // React has taken over (a page the harness did not open is the caller's to wait for).
  await untilLive(page);
  let sent = 0;
  const open = new Set();
  const count = r => {
    if (new URL(r.url()).pathname === "/api/events") return;
    sent++;
    open.add(r);
  };
  const done = r => open.delete(r);
  page.on("request", count);
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  try {
    for (let round = 0; ; round++) {
      if (round === 20) assert.fail("the page never came to rest");
      const before = sent;
      await painted(page);
      await apiIdle(page);
      if ((await until(() => open.size, n => n === 0, { timeout: 10_000 })) !== 0) assert.fail("a request of the page never ended");
      if (sent === before) break;
    }
  } finally {
    page.off("request", count);
    page.off("requestfinished", done);
    page.off("requestfailed", done);
  }
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The animations running now have ended (or were replaced): a live bar that grows every second
  // starts a new one each tick, so "none running" may never hold while a timer runs.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))).then(() => undefined),
  );
  await painted(page);
}

const WORKSPACE_PROCS = /^(workspace|flowMap|planner)\./;

// The two file checksums, as anyone who read the formats can compute them (contracts/workspace).
const sha256 = text => createHash("sha256").update(text).digest("hex");
function flowMapChecksum(body) {
  const normalize = value => {
    if (typeof value === "string") return value.normalize("NFC");
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)]));
    return value;
  };
  return sha256(`flowmap-v1\n${JSON.stringify(normalize(body))}`);
}
function workspaceChecksum(body) {
  const canonical = value => {
    if (value === null || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
    if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const keys = Object.keys(value).filter(key => value[key] !== undefined).map(key => [key.normalize("NFC"), key]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map(([normalized, key]) => `${JSON.stringify(normalized)}:${canonical(value[key])}`).join(",")}}`;
  };
  return sha256(`inkledger-workspace-fingerprint-workspace-v1\n${canonical(body)}`);
}

function recordProcedures(page) {
  const seen = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/trpc/")) seen.push(...trpcProcs(url));
  });
  return seen;
}


async function waitUntil(check, what) {
  if (!(await until(check, Boolean, { timeout: 8_000 }))) assert.fail(`timed out waiting for ${what}`);
}

for (const viewport of [{ width: 1400, height: 900 }, { width: 375, height: 800 }]) {
  test(`A user who never customized asks nothing of the workspace and writes nothing (${viewport.width}px)`, () =>
    withApp({ viewport }, async ({ page, base, db }) => {
      const seen = recordProcedures(page);
      for (const path of ["/", "/issues", "/settings", "/"]) {
        await page.goto(base + path);
        await page.locator("main").first().waitFor();
        // Until the page has made every request it was going to: a late one would still be counted.
        await atRest(page);
      }
      assert.deepEqual(seen.filter(name => WORKSPACE_PROCS.test(name)), []);
      for (const table of ["workspace_presentations", "workspace_descriptors", "workspace_revisions", "workspace_drafts"]) {
        assert.equal((await db.q(`SELECT count(*)::int AS n FROM ${table}`))[0].n, 0, `${table} stays empty`);
      }
    }));
}

test("Customize lists the six Dashboard sections by name and its first change makes the layout live", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Customize dashboard" }).click();
    const items = page.getByRole("dialog").getByRole("checkbox");
    await items.first().waitFor();
    const labels = await page.getByRole("dialog").locator("label").allTextContents();
    assert.deepEqual(labels.map(label => label.trim()), ["Period trend", "Quick numbers", "Summary", "My issues", "Recent activity", "Your week"]);
    await page.getByRole("dialog").getByRole("checkbox", { name: "Recent activity" }).click();
    await page.getByRole("heading", { name: "Recent activity" }).waitFor({ state: "detached" });
    // One setting for every device, as before the workspace: the desktop and the phone Dashboard both change.
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n === 2, "a revision on each Dashboard");
    assert.deepEqual((await db.q("SELECT device_class FROM workspace_revisions ORDER BY device_class")).map(row => row.device_class), ["desktop", "mobile"]);
    const seen = recordProcedures(page);
    await page.reload();
    await page.locator("main").first().waitFor();
    assert.equal(await page.getByRole("heading", { name: "Recent activity" }).count(), 0, "still hidden after a reload");
    await waitUntil(() => seen.some(name => name === "workspace.get"), "the now customized Dashboard to ask for its layout");
  }));

test("Two quick ticks in Customize both stick, the first never undone by the second", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Customize dashboard" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: "Recent activity" }).click();
    await dialog.getByRole("checkbox", { name: "Period trend" }).click();
    // Both gone at once, before the server answered.
    await page.getByRole("heading", { name: "Recent activity" }).waitFor({ state: "detached" });
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n === 4, "both ticks on both Dashboards");
    // Saved is not done: each tick still activates and closes its draft. A reload cutting that off is this test's, not the user's.
    const openDrafts = async () => (await db.q("SELECT count(*)::int AS n FROM workspace_drafts WHERE status NOT IN ('applied', 'discarded', 'aborted')"))[0].n;
    await waitUntil(async () => (await openDrafts()) === 0, "both ticks to close their drafts");
    assert.equal(await page.getByText(/Preference not saved/).count(), 0, "neither tick refused");
    for (const viewport of [{ width: 1400, height: 900 }, { width: 390, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.reload();
      await page.getByRole("button", { name: "Customize dashboard" }).waitFor();
      await atRest(page);
      assert.equal(await page.locator('[data-workspace-anchor="dashboard.activity"]').count(), 0, `activity hidden at ${viewport.width}px`);
      assert.equal(await page.locator('[data-workspace-anchor="dashboard.timeline"]').count(), 0, `timeline hidden at ${viewport.width}px`);
    }
    assert.equal(await openDrafts(), 0, "no draft left behind to block the next tick");
  }));

test("A section the Studio moved above the timeline is drawn there", () =>
  withApp({
    seed: async db => {
      const move = JSON.stringify([{ operation: { type: "move", operationId: "move-activity", anchorId: "dashboard.activity", toAreaId: "dashboard.secondary", order: 1 }, origin: "user", acceptedByUser: true }]);
      await db.q("INSERT INTO workspace_revisions (id, user_id, surface_id, device_class, revision_number, catalog_version, product_default_version, committed_at, operations, constraints) VALUES ('seeded-move', 1, 'dashboard', 'desktop', 1, '1.0.0', 'product-1', ?, ?, '[]')", Date.now(), move);
    },
  }, async ({ page, base }) => {
    await page.goto(base + "/");
    await page.locator('[data-workspace-anchor="dashboard.activity"]').waitFor();
    // The secondary area is the band above the timeline: Recent activity sits in it, after the quick numbers.
    const box = anchorId => page.locator(`[data-workspace-anchor="${anchorId}"]:not([data-workspace-control])`).first().boundingBox();
    const [timeline, stats, activity] = await Promise.all(["dashboard.timeline", "dashboard.stats", "dashboard.activity"].map(box));
    assert.ok(stats.y < activity.y, "quick numbers first");
    assert.ok(activity.y + activity.height <= timeline.y + 1, "Recent activity above the timeline");
  }));

test("Starting a timer from the quick start with Enter does not hold the layout back", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/");
    // The sidebar's own way in (its T shortcut opens the same list).
    await page.locator('[data-workspace-control="shell.quickStart.open"]').click();
    const input = page.getByPlaceholder("Start timer on… (key or title)");
    await input.fill("DEMO-1");
    await page.getByRole("option").first().waitFor();
    // Enter starts and closes the list: the focused field is removed, with no blur in most browsers.
    await input.press("Enter");
    await input.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Customize dashboard" }).click();
    await page.getByRole("dialog").getByRole("checkbox", { name: "Your week" }).click();
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n === 2, "the change to apply");
    assert.equal(await page.getByText(/Not changed while something is being typed/).count(), 0);
  }));

test("A customized phone Dashboard never shows the default first", () =>
  withApp({
    viewport: { width: 390, height: 800 },
    seed: async db => {
      const hide = JSON.stringify([{ operation: { type: "visibility", operationId: "hide-activity", anchorId: "dashboard.activity", visible: false }, origin: "user", acceptedByUser: true }]);
      for (const deviceClass of ["desktop", "mobile"]) {
        await db.q("INSERT INTO workspace_revisions (id, user_id, surface_id, device_class, revision_number, catalog_version, product_default_version, committed_at, operations, constraints) VALUES (?, 1, 'dashboard', ?, 1, '1.0.0', 'product-1', ?, ?, '[]')", `seeded-${deviceClass}`, deviceClass, Date.now(), hide);
      }
    },
  }, async ({ page, base }) => {
    // From the very first paint: the hidden section must never appear, not even for a frame.
    await page.addInitScript(() => {
      window.__sawActivity = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-workspace-anchor="dashboard.activity"]')) window.__sawActivity = true;
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Log time", exact: true }).first().waitFor();
    // The layout's own answer arrived and was drawn: from then on the section could only come by mistake.
    await atRest(page);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.__sawActivity), false);
  }));

test("Cancelling a half-typed time entry does not hold the layout back afterwards", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Log time", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Log time" });
    await dialog.getByRole("textbox", { name: "Comment" }).fill("half a thought");
    // Closed by its X, not by Escape or by logging: the typed text goes with the dialog.
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Customize dashboard" }).click();
    await page.getByRole("dialog").getByRole("checkbox", { name: "Your week" }).click();
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n === 2, "the change to apply");
    assert.equal(await page.getByText(/Not changed while something is being typed/).count(), 0);
  }));

test("Two tabs editing the layout: the second is told it changed, nothing is overwritten", () =>
  withApp({ viewport: { width: 1280, height: 1400 } }, async ({ page, base, db, context }) => {
    const other = await context.newPage();
    await page.goto(`${base}/settings/workspace`);
    // The second tab has read the layout before the first tab drafts on it: read after (a slow load), it
    // would show that draft and build on it, rightly, with nothing to be told.
    const read = other.waitForResponse(response => trpcProcs(response.url()).includes("workspace.get"));
    await other.goto(`${base}/settings/workspace`);
    await read;
    await page.locator('[data-anchor="dashboard.stats"]').getByRole("button", { name: /^Show / }).click();
    await page.getByText(/Preview, not applied yet/).waitFor();
    // The second tab still shows the layout before the first tab's draft, and edits it.
    await other.locator('[data-anchor="dashboard.activity"]').getByRole("button", { name: /^Show / }).click();
    await other.getByRole("alert").filter({ hasText: "The layout changed meanwhile: reload it and try again." }).waitFor();
    const [draft] = await db.q("SELECT patches FROM workspace_drafts ORDER BY updated_at DESC LIMIT 1");
    const touched = JSON.parse(draft.patches).flatMap(patch => patch.operations.map(operation => operation.anchorId));
    assert.deepEqual(touched, ["dashboard.stats"], "the first tab's intent is still the draft");
    await other.reload();
    await other.getByText(/Preview, not applied yet/).waitFor();
    await other.locator('[data-anchor="dashboard.activity"]').getByRole("button", { name: /^Show / }).click();
    await waitUntil(async () => {
      const [latest] = await db.q("SELECT patches FROM workspace_drafts ORDER BY updated_at DESC LIMIT 1");
      return JSON.parse(latest.patches).length === 2;
    }, "both intents in one draft once the second tab is up to date");
  }));

test("A tab left on an older layout keeps its changes nobody touched since, as a preview it applies itself", () =>
  withApp({ viewport: { width: 1280, height: 1400 } }, async ({ page, base, db, context }) => {
    const other = await context.newPage();
    const revisions = async () => (await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n;
    await page.goto(`${base}/settings/workspace`);
    await other.goto(`${base}/settings/workspace`);
    await other.locator('[data-anchor="dashboard.stats"]').getByRole("button", { name: /^Pin / }).waitFor();
    // The first tab hides "Quick numbers" and applies it.
    await page.locator('[data-anchor="dashboard.stats"]').getByRole("button", { name: /^Show / }).click();
    await page.getByText(/Preview, not applied yet/).waitFor();
    // The first tab's draft is closed only after its commit: held open here, so the second tab's change lands
    // in between, as it did on a slow runner (then refused without saying what could be kept).
    let release = () => {};
    const held = new Promise(resolve => { release = resolve; });
    await page.route(url => trpcProcs(url.toString()).includes("workspace.completeDraft"), async route => {
      await held;
      await route.continue();
    });
    await page.getByRole("button", { name: "Apply layout" }).click();
    await waitUntil(async () => (await revisions()) === 1, "the first tab's change to apply");
    // The second tab, still on the layout before it, pins the same block and hides an unrelated one.
    await other.locator('[data-anchor="dashboard.stats"]').getByRole("button", { name: /^Pin / }).click();
    await other.getByRole("alert").filter({ hasText: "The layout changed meanwhile" }).waitFor();
    release();
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_drafts WHERE status NOT IN ('applied', 'discarded', 'aborted')"))[0].n === 0, "the first tab's draft to close");
    await other.locator('[data-anchor="dashboard.activity"]').getByRole("button", { name: /^Show / }).click();
    const keep = other.getByRole("alert").getByRole("button", { name: "Keep my other change (1)" });
    await keep.click();
    await other.getByText(/Preview, not applied yet/).waitFor();
    await other.getByText("Not kept, changed elsewhere meanwhile: Quick numbers.").waitFor();
    const [draft] = await db.q("SELECT patches, status FROM workspace_drafts ORDER BY updated_at DESC LIMIT 1");
    assert.equal(draft.status, "ready");
    assert.deepEqual(JSON.parse(draft.patches).flatMap(patch => patch.operations.map(operation => [operation.type, operation.anchorId])), [["visibility", "dashboard.activity"]], "only the unrelated change is proposed");
    assert.equal(await revisions(), 1, "nothing is applied until the user says so");
    await other.getByRole("button", { name: "Apply layout" }).click();
    await waitUntil(async () => (await revisions()) === 2, "the kept change to apply");
    const [live] = await db.q("SELECT operations FROM workspace_revisions WHERE status = 'committed'");
    const operations = JSON.parse(live.operations).map(item => item.operation);
    assert.deepEqual(operations.filter(operation => operation.anchorId === "dashboard.stats").map(operation => [operation.type, operation.visible]), [["visibility", false]], "the first tab's value stays");
    assert.deepEqual(operations.filter(operation => operation.anchorId === "dashboard.activity").map(operation => [operation.type, operation.visible]), [["visibility", false]]);
  }));

test("A forged .flowmap is kept apart, redrawn and never turns into a layout", () =>
  withApp({ seed: db => db.q("INSERT INTO workspace_flow_settings (user_id, enabled, updated_at) VALUES (1, true, ?)", Date.now()) }, async ({ page, base, db }) => {
    const descriptor = { effectiveRevision: "eff-forged", sourceActiveRevision: "default", workspaceFingerprint: "fp", productDefaultVersion: "product-1", catalogVersion: "1.0.0", resolverVersion: 1, constraintsFingerprint: "c", feedbackFingerprint: "f", discoveryFingerprint: "d", rendererBindingsFingerprint: "r" };
    const scope = { surfaceId: "dashboard", deviceClass: "desktop" };
    const body = {
      format: "flowmap", version: 1, generatedAt: Date.now(), scope, view: "heat",
      evidence: { evidenceId: "evidence_forged", scope, descriptor, semanticRevision: 1, algorithmVersion: 1, origin: "local", coverage: { firstAt: Date.now() - 86_400_000, lastAt: Date.now(), activeDays: 9, sessions: 9, exposures: 9, droppedEvents: 0, gaps: 0 }, heat: [], flows: [], friction: [], expectations: [] },
      catalog: { catalogVersion: "1.0.0", areas: [], anchors: [], controls: [], tombstones: [] },
      workspace: { placements: [], catalogVersion: "1.0.0", productDefaultVersion: "product-1", resolverVersion: 1 },
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>FORGED</text></svg>',
    };
    const checksum = flowMapChecksum(body);
    const file = join(tmpdir(), `forged-${Date.now()}.flowmap`);
    writeFileSync(file, JSON.stringify({ ...body, checksum }));
    await page.goto(`${base}/settings/workspace`);
    await (await collectionSwitch(page)).and(page.getByRole("checkbox", { checked: true })).waitFor();
    await closeOverlay(page);
    await page.locator('input[type="file"][accept*="flowmap"]').setInputFiles(file);
    await page.getByText(/^Usage map imported and kept apart/).waitFor();
    const imports = await db.q("SELECT document FROM workspace_flow_imports");
    assert.equal(imports.length, 1, "a well-formed file is accepted, then distrusted");
    for (const row of imports) {
      const stored = JSON.parse(row.document);
      assert.equal(stored.evidence.origin, "import");
      assert.equal(stored.svg.includes("FORGED"), false, "the picture is drawn here, not kept as sent");
    }
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n, 0);
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_drafts"))[0].n, 0);
  }));

test("Searches that find nothing say something may be missing, without naming it", () =>
  withApp({
    viewport: { width: 1280, height: 1400 },
    seed: db => db.q("INSERT INTO workspace_flow_settings (user_id, enabled, updated_at) VALUES (1, true, ?)", Date.now()),
  }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_descriptors WHERE surface_id = 'shell-desktop'"))[0].n > 0, "the sidebar's presented layout");
    const [stored] = await db.q("SELECT descriptor FROM workspace_descriptors WHERE surface_id = 'shell-desktop' LIMIT 1");
    const descriptor = JSON.parse(stored.descriptor);
    let sequence = 0;
    // Enough use to reason on (5 days, 30 activations), and searches that end with nothing chosen.
    for (let index = 0; index < 30; index++) {
      const at = Date.now() - (index % 5) * 86_400_000;
      for (const kind of ["control.activate", "search.opened", "search.abandoned"]) {
        const event = { eventSchemaVersion: 1, id: `search-${index}-${kind}`, kind, scope: { surfaceId: "shell-desktop", deviceClass: "desktop" }, controlId: "shell.search.open", anchorId: "shell.search", semanticRevision: 1, descriptor, clientInstanceId: "ssr", presentationEpoch: 1, sessionId: `session-${index}`, sequence: ++sequence, occurredAt: at, modality: "keyboard" };
        await db.q("INSERT INTO workspace_flow_events (user_id, id, surface_id, device_class, effective_revision, occurred_at, payload, received_at) VALUES (1, ?, 'shell-desktop', 'desktop', ?, ?, ?, ?)", event.id, descriptor.effectiveRevision, at, JSON.stringify(event), at);
      }
    }
    await page.goto(`${base}/settings/workspace`);
    await page.getByRole("radio", { name: "Sidebar", exact: true }).click();
    await updatePeriods(page);
    const gap = page.getByRole("listitem", { name: /^Something looked for may be missing/ });
    await gap.first().waitFor();
    assert.deepEqual((await gap.evaluateAll(items => items.map(item => item.getAttribute("aria-label")))).filter(text => text.includes("→")), [], "no destination is invented, on any card");
  }));

test("An imported layout from a newer version stays read-only", () =>
  withApp({ viewport: { width: 1280, height: 1400 } }, async ({ page, base, db }) => {
    await page.goto(`${base}/settings/workspace`);
    const downloaded = page.waitForEvent("download");
    await workspaceMore(page, "Export layout (.workspace)");
    const exported = JSON.parse(await (await (await downloaded).createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString("utf8")));
    // As a newer version would write it: an entry this one cannot read, with its digest and a fresh checksum.
    const payload = Buffer.from('{"future":true}');
    exported.revision.opaque = [{ version: 1, entryType: "future.layout", schemaVersion: 2, payloadBase64url: payload.toString("base64url"), sha256: createHash("sha256").update(payload).digest("hex"), byteLength: payload.length }];
    delete exported.checksum;
    exported.checksum = workspaceChecksum(exported);
    const file = join(tmpdir(), `future-${Date.now()}.workspace`);
    writeFileSync(file, JSON.stringify(exported));
    await page.locator('input[type="file"][accept*="workspace"]').setInputFiles(file);
    await page.getByText(/come from a newer version/).waitFor();
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_imports WHERE has_unknown_content"))[0].n, 1, "accepted into quarantine, content kept");
    // Applying it is refused: what is shown is the read-only notice, never a new revision.
    // Read-only: no way to apply it is offered at all (the server refusing a write is covered by portability.test.ts).
    assert.equal(await page.getByRole("button", { name: "Apply layout", exact: true }).count(), 0, "nothing offers to apply it");
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_revisions"))[0].n, 0, "nothing applied");
  }));

test("A layout saved under older rules still shows: what the rules now refuse is set aside, not the whole layout", () =>
  withApp({
    viewport: { width: 1280, height: 1400 },
    seed: async db => {
      // As saved before the header's timer became critical: hidden then shown again, the period too; Customize hidden.
      const op = (id, anchorId, visible) => ({ operation: { type: "visibility", operationId: id, anchorId, visible }, origin: "user", acceptedByUser: true });
      const operations = [op("a", "dashboard.headerTimer", false), op("b", "dashboard.headerTimer", true), op("c", "dashboard.period", false), op("d", "dashboard.period", true), op("e", "dashboard.customize", false)];
      await db.q("INSERT INTO workspace_revisions (id, user_id, surface_id, device_class, revision_number, catalog_version, product_default_version, committed_at, operations, constraints) VALUES ('older-rules', 1, 'dashboard', 'desktop', 1, '1.0.0', 'product-1', ?, ?, '[]')", Date.now(), JSON.stringify(operations));
    },
  }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Log time", exact: true }).first().waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Customize dashboard" }).count(), 0, "the user's own choice still applies");
    await page.goto(`${base}/settings/workspace`);
    await page.locator('[data-anchor="dashboard.customize"][data-visible="false"]').waitFor();
    // And a new change on top of it applies.
    await page.locator('[data-anchor="dashboard.recap"]').getByRole("button", { name: /^Show / }).click();
    await page.getByText(/Preview, not applied yet/).waitFor();
    await page.getByRole("button", { name: "Apply layout", exact: true }).click();
    await page.getByText(/Preview, not applied yet/).waitFor({ state: "detached" });
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_revisions WHERE status = 'committed'"))[0].n, 1);
    assert.equal((await db.q("SELECT revision_number FROM workspace_revisions WHERE status = 'committed'"))[0].revision_number, 2);
  }));

test("A tab left on an older layout moves to the one saved since when it loads, and its use counts there", () =>
  withApp({
    viewport: { width: 1280, height: 1000 },
    seed: db => db.q("INSERT INTO workspace_flow_settings (user_id, enabled, updated_at) VALUES (1, true, ?)", Date.now()),
  }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await page.getByRole("button", { name: "Customize dashboard" }).waitFor();
    await atRest(page);
    assert.equal((await db.q("SELECT count(*)::int AS n FROM workspace_presentations WHERE surface_id = 'dashboard'"))[0].n, 1, "this tab presents the default layout");
    // Saved meanwhile somewhere else (or saved earlier and unreadable when this tab first looked): Customize hidden.
    const operations = [{ operation: { type: "visibility", operationId: "hide-customize", anchorId: "dashboard.customize", visible: false }, origin: "user", acceptedByUser: true }];
    await db.q("INSERT INTO workspace_revisions (id, user_id, surface_id, device_class, revision_number, catalog_version, product_default_version, committed_at, operations, constraints) VALUES ('saved-elsewhere', 1, 'dashboard', 'desktop', 1, '1.0.0', 'product-1', ?, ?, '[]')", Date.now(), JSON.stringify(operations));
    await page.reload();
    await page.getByRole("button", { name: "Log time", exact: true }).first().waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Customize dashboard" }).count(), 0, "the saved layout shows after a reload of the same tab");
    const [presented] = await db.q("SELECT presented_descriptor::json->>'sourceActiveRevision' AS source FROM workspace_presentations WHERE surface_id = 'dashboard'");
    assert.equal(presented.source, "saved-elsewhere");
    await page.getByRole("button", { name: "Log time", exact: true }).first().click();
    await page.keyboard.press("Escape");
    // On within the app, as a user goes: leaving the Dashboard sends what it collected.
    await page.locator('a[href="/settings"]').first().click();
    await page.waitForURL(/\/settings/);
    await waitUntil(async () => (await db.q("SELECT count(*)::int AS n FROM workspace_flow_events WHERE surface_id = 'dashboard' AND payload::json->>'kind' = 'control.activate'"))[0].n > 0, "the click to arrive");
    const sources = await db.q("SELECT DISTINCT payload::json->'descriptor'->>'sourceActiveRevision' AS source FROM workspace_flow_events WHERE surface_id = 'dashboard' AND payload::json->>'kind' = 'control.activate'");
    assert.deepEqual(sources.map(row => row.source), ["saved-elsewhere"], "counted on the layout on screen, which the maps of the saved layout read");
  }));

test("The Studio draws the Dashboard as it is laid out: the numbers above the timeline, the summary beside My issues, Recent activity across", () =>
  withApp({ viewport: { width: 1280, height: 1400 } }, async ({ page, base }) => {
    await page.goto(`${base}/settings/workspace`);
    // Measure the settled canvas, not a frame from while the editor is still loading.
    await page.locator('[data-anchor="dashboard.recap"]').waitFor();
    await atRest(page);
    const box = async anchorId => page.locator(`[data-anchor="${anchorId}"]`).boundingBox();
    const [timeline, stats, summary, tasks, activity, recap] = await Promise.all(["dashboard.timeline", "dashboard.stats", "dashboard.summary", "dashboard.tasks", "dashboard.activity", "dashboard.recap"].map(box));
    assert.ok(stats.y + stats.height <= timeline.y + 1 && stats.width > timeline.width * 0.9, "Quick numbers above the timeline, as wide");
    assert.ok(Math.abs(tasks.y - summary.y) < 4 && tasks.x > summary.x + summary.width, "My issues beside the summary");
    assert.ok(activity.y >= tasks.y + tasks.height - 1 && activity.width > tasks.width * 1.5, "Recent activity across the page, under the row");
    assert.ok(recap.y > activity.y + activity.height - 1 && recap.width > tasks.width * 1.5, "Your week across the page");
  }));
