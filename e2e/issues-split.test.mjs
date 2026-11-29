import { test } from "node:test";
import assert from "node:assert/strict";
import { AXE, TAB, painted, withApp } from "./harness.mjs";
import { seedDense } from "./fixtures/dense.mjs";
import { LOOKS, lookName, scanLayout } from "./visual-sweep.mjs";

// The Issues page's split (docs/design-system.md §7.1): the preview beside the list is resized on its edge
// (dragged, by the keys, back to the default by a double click) and keeps its width on this device. At rest
// the catalogue fits its list (Updated and Due leave when the list is too narrow for them) and
// nothing is frozen; a list narrower still freezes the first columns (pick, star, key, title) and last ones
// (timer, actions) while the middle scrolls sideways. Its header stays under the bars while the rows scroll.

const previewWidth = page => page.locator("[data-issues-preview]").evaluate(el => el.getBoundingClientRect().width);

/**
 * The split as drawn, read in one frame: the preview's and the list's widths, the list's least width
 * (`--list-min`) and the handle's limits.
 */
const readSplit = page =>
  page.evaluate(() => {
    const host = document.querySelector("[data-list-min-host]");
    const handle = document.querySelector("[role=separator][aria-controls=issues-preview]");
    return {
      preview: document.querySelector("[data-issues-preview]").getBoundingClientRect().width,
      list: document.querySelector("section[data-workspace-anchor='issues.catalog']").getBoundingClientRect().width,
      listMin: parseFloat(host.style.getPropertyValue("--list-min")),
      max: Number(handle.getAttribute("aria-valuemax")),
    };
  });

/**
 * The split has stopped changing: the same widths and limits for three frames running. A new width settles
 * over a few frames — the list's columns are measured again once it narrows (useStickyTable), which can raise
 * its least width, and the grid's track then clamps the preview to it — and a loaded machine takes longer.
 */
const splitSettled = page =>
  page.evaluate(() => new Promise(done => {
    const host = document.querySelector("[data-list-min-host]");
    const handle = document.querySelector("[role=separator][aria-controls=issues-preview]");
    const read = () => [
      document.querySelector("[data-issues-preview]").getBoundingClientRect().width,
      document.querySelector("section[data-workspace-anchor='issues.catalog']").getBoundingClientRect().width,
      host.style.getPropertyValue("--list-min"),
      handle.getAttribute("aria-valuemax"),
      handle.getAttribute("aria-valuenow"),
    ].join();
    let last = "", same = 0, frames = 0;
    const tick = () => {
      const now = read();
      same = now === last ? same + 1 : 0;
      last = now;
      // Never settling is the assertions' to report (at most 240 frames).
      if (same >= 3 || ++frames > 240) done(); else requestAnimationFrame(tick);
    };
    tick();
  }));

test("issues: the preview is resized on its edge and keeps its width", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 } }, async ({ page, base }) => {
    await page.goto(base + "/issues");
    const handle = page.getByRole("separator", { name: /^Resize the preview/ });
    await handle.waitFor();
    assert.equal(await handle.getAttribute("aria-controls"), "issues-preview");
    const before = await previewWidth(page);
    assert.ok(Math.abs(before - 26 * 14) <= 1, `the default is 26rem (${before})`);

    // Dragged 120 px to the left: the preview is 120 px wider.
    const box = await handle.boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(box.x + box.width / 2 - i * 20, y);
    await page.mouse.up();
    // Let go: the width is set at once, the handle's value once its observer has seen the pane (next frame).
    await painted(page);
    const dragged = await previewWidth(page);
    assert.ok(Math.abs(dragged - (before + 120)) <= 2, `dragged to ${dragged}, expected ${before + 120}`);
    assert.equal(Number(await handle.getAttribute("aria-valuenow")), Math.round(dragged));

    // Grabbed while the list is scrolled: the page stays where it was (the pane stays put beside it).
    await page.evaluate(() => document.getElementById("main").scrollTo(0, 400));
    const scrolled = await page.evaluate(() => document.getElementById("main").scrollTop);
    const grab = await handle.boundingBox();
    await page.mouse.move(grab.x + grab.width / 2, grab.y + grab.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    // A scroll would come with the focus or the pane's observer, before the next frames are drawn.
    await painted(page);
    assert.equal(await page.evaluate(() => document.getElementById("main").scrollTop), scrolled, "grabbing the edge never scrolls the page");
    await page.evaluate(() => document.getElementById("main").scrollTo(0, 0));

    // Kept after a reload.
    await page.reload();
    await handle.waitFor();
    // The list's rows in (it is busy until its answer): its least width is measured from them (useStickyTable),
    // and End below goes only as far as that leaves the list. Pressed before, it went as far as 480 px.
    await page.locator("section[data-workspace-anchor='issues.catalog'] .sticky-table tbody tr").first().waitFor();
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
    assert.ok(Math.abs((await previewWidth(page)) - dragged) <= 1, "the width survives a reload");

    // Keys: → narrows by 16 px, Shift+← widens by 64, Home to 320, End to the largest (the list keeps 480).
    await handle.focus();
    await page.keyboard.press("ArrowRight");
    assert.ok(Math.abs((await previewWidth(page)) - (dragged - 16)) <= 1, "→ narrows it by 16 px");
    await page.keyboard.press("Shift+ArrowLeft");
    assert.ok(Math.abs((await previewWidth(page)) - (dragged + 48)) <= 1, "Shift+← widens it by 64 px");
    await page.keyboard.press("Home");
    assert.equal(Math.round(await previewWidth(page)), 320, "Home: its smallest");
    await page.keyboard.press("End");
    // Read once the split has settled: the list, narrowed, is measured again and its least width can grow.
    await splitSettled(page);
    const { preview: widest, list, listMin, max } = await readSplit(page);
    assert.equal(Math.round(widest), max);
    assert.ok(list >= 480 - 1, `the list keeps 480 px (${list})`);
    assert.ok(widest <= 1440 * 0.6 + 1, "at most 60% of the window");
    // At its widest the list keeps its least width (the row's name frozen, one column scrolling beside it):
    // scrolled to the end, every row's key is still there, not under anything.
    assert.ok(listMin > 480 ? list >= listMin - 1 : true, `the list keeps its table's least width (${list} < ${listMin})`);
    const main = page.locator(".sticky-table").last();
    assert.equal(await main.getAttribute("data-sticky"), "", "the row's name stays frozen");
    await main.locator("[data-slot=table-container]").evaluate(s => (s.scrollLeft = s.scrollWidth));
    // The other groups follow on the scroll event, drawn by the next frames.
    await painted(page);
    const hidden = await main.evaluate(w =>
      [...w.querySelectorAll("table[data-slot=table] tbody tr")]
        .map(tr => tr.cells[2])
        .filter(td => { const b = td.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; })
        .filter(td => { const b = td.getBoundingClientRect(); return !td.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); })
        .map(td => td.textContent)
    );
    assert.deepEqual(hidden, [], "every row's key stays in sight at the narrowest list, scrolled to the end");
    await main.locator("[data-slot=table-container]").evaluate(s => (s.scrollLeft = 0));

    // A double click: back to the default, and nothing kept.
    await handle.dblclick();
    assert.ok(Math.abs((await previewWidth(page)) - before) <= 1, "a double click restores the default");
    assert.equal(await page.evaluate(() => localStorage.getItem("ikl-issues-preview-width")), null);
  }));

/** Where a cell is, in the viewport. */
const left = cell => cell.evaluate(el => el.getBoundingClientRect().left);

test("issues: frozen columns stay put while the middle scrolls, in every look", { timeout: 600_000 }, () =>
  withApp({ seed: seedDense, viewport: { width: 1440, height: 900 }, env: { RATE_LIMIT: "off" } }, async ({ page, base, db }) => {
    for (const look of LOOKS) {
      const [variant, contrast, scheme] = look;
      const name = lookName(look);
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = EXCLUDED.theme_variant, theme_contrast = EXCLUDED.theme_contrast", variant, contrast);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await page.addInitScript(([v, c]) => {
        localStorage.setItem("ikl-locale", "it");
        localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c }));
        localStorage.removeItem("ikl-issues-preview-width");
      }, [variant, contrast]);
      await page.goto(base + "/issues");
      const table = page.locator(".sticky-table").last();
      await table.locator("tbody tr").first().waitFor();
      await page.mouse.move(0, 0);
      // Settled: the list and the favourites both drawn, their shared columns measured and applied (both
      // load on their own; a slower machine draws one first).
      const settled = sticky => page.waitForFunction(sticky => {
        if (document.querySelector('[aria-busy="true"]')) return false;
        const heads = [...document.querySelectorAll(".sticky-table table[data-slot=table] thead tr")];
        if (heads.length < 2 || [...document.querySelectorAll(".sticky-table")].some(w => w.hasAttribute("data-sticky") !== sticky || !w.querySelector("tbody tr"))) return false;
        const at = tr => [...tr.cells].map(c => Math.round(c.getBoundingClientRect().left)).join();
        return heads.every(h => at(h) === at(heads[0]));
      }, sticky);
      const scroller = table.locator("[data-slot=table-container]");
      // What holds at rest and narrowed alike: nothing overlaps, one column template, no row past the panel.
      const common = async when => {
        assert.deepEqual(await page.evaluate(scanLayout), [], `${name} ${when}: nothing overlaps, unscrolled`);
        // One column template: the favourites' columns and the rest's are at the same places.
        const columns = await page.evaluate(() =>
          [...document.querySelectorAll(".sticky-table table[data-slot=table] thead tr")].map(tr => [...tr.cells].map(c => { const b = c.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.width)]; }))
        );
        assert.ok(columns.length >= 2, `${name} ${when}: favourites and the rest are both shown`);
        for (const other of columns.slice(1)) assert.deepEqual(other, columns[0], `${name} ${when}: the groups' columns line up`);
        // No row drawn past the panel's content: beside the section's padding edge nothing of the table shows.
        const past = await page.evaluate(() => {
        const section = document.querySelector("section[data-workspace-anchor='issues.catalog']");
        const st = getComputedStyle(section);
        const s = section.getBoundingClientRect();
        const right = s.right - parseFloat(st.paddingRight);
        const out = [];
        for (const tr of document.querySelectorAll(".sticky-table tbody tr")) {
          const r = tr.getBoundingClientRect();
          if (r.height < 1 || r.top < 0 || r.bottom > innerHeight) continue;
          const last = tr.cells[tr.cells.length - 1].getBoundingClientRect();
          if (last.right > right + 1) out.push(`last cell ${last.right} > ${right}`);
          const hit = document.elementFromPoint(right + 4, r.top + r.height / 2);
          if (hit && tr.contains(hit)) out.push(`row shows at ${right + 4}`);
        }
        return out;
        });
        assert.deepEqual(past, [], `${name} ${when}: no row past the panel's content`);
      };

      // At rest, the preview at its default width: the table fits (the dates may have left), nothing is frozen,
      // no edge is drawn, and every column's header is whole.
      await settled(false);
      assert.ok((await scroller.evaluate(s => s.scrollWidth - s.clientWidth)) <= 0, `${name}: no sideways scroll at rest`);
      const clipped = await page.evaluate(() =>
        [...document.querySelectorAll(".sticky-table table[data-slot=table] thead th")]
          .filter(th => th.getBoundingClientRect().width > 0)
          .filter(th => {
            const b = th.getBoundingClientRect();
            const label = th.querySelector(":scope > :is([data-col], button)")?.getBoundingClientRect();
            const hit = label && document.elementFromPoint(label.left + 2, label.top + label.height / 2);
            return label && (label.left < b.left - 0.5 || label.right > b.right + 0.5 || (hit && !th.contains(hit)));
          })
          .map(th => th.textContent.trim())
      );
      assert.deepEqual(clipped, [], `${name}: every header whole at rest`);
      const edges = await page.evaluate(() =>
        [...document.querySelectorAll(".sticky-table [data-stick-edge]")].flatMap(c => ["::before", "::after"].map(p => getComputedStyle(c, p).content)).filter(c => c !== "none" && c !== "normal")
      );
      assert.deepEqual(edges, [], `${name}: no frozen edge at rest`);
      // The row's actions show at rest (quiet, never hover-only).
      const actions = await table.locator("tbody tr").nth(1).locator("td[data-stick='r1'] button").first().evaluate(b => {
        const r = b.getBoundingClientRect();
        let op = 1;
        for (let el = b; el; el = el.parentElement) op *= Number(getComputedStyle(el).opacity);
        return { op, w: r.width, color: getComputedStyle(b).color };
      });
      assert.ok(actions.op === 1 && actions.w > 0 && !actions.color.endsWith(", 0)"), `${name}: row actions visible at rest (${JSON.stringify(actions)})`);
      await common("at rest");

      // The list narrowed (the preview 160 px wider): the table overflows and freezes, both ends (the list at its
      // least width, where the end scrolls with the middle, is the first test's).
      await page.getByRole("separator", { name: /^Ridimensiona|^Resize/ }).focus();
      // Widened 16 px at a time until the table scrolls well sideways.
      for (let i = 0; i < 30 && (await scroller.evaluate(s => s.scrollWidth - s.clientWidth)) < 64; i++) {
        await page.keyboard.press("ArrowLeft");
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
      await settled(true);
      await page.mouse.move(0, 0);
      assert.equal(await table.getAttribute("data-sticky"), "", `${name}: the columns stick`);
      const overflow = await scroller.evaluate(s => s.scrollWidth - s.clientWidth);
      assert.ok(overflow > 40, `${name}: the table scrolls sideways (${overflow})`);
      assert.equal(await table.getAttribute("data-free-end"), null, `${name}: both ends stay frozen`);
      await common("narrowed");

      const row = table.locator("tbody tr").first();
      const cells = { key: row.locator('td[data-stick="3"]'), title: row.locator('td[data-stick="4"]'), timer: row.locator('td[data-stick="r2"]'), status: row.locator("td:nth-child(5)") };
      const at = {};
      for (const [k, cell] of Object.entries(cells)) at[k] = await left(cell);
      assert.equal(await table.getAttribute("data-under-start"), null, `${name}: nothing under the start yet`);
      await scroller.evaluate(s => (s.scrollLeft = s.scrollWidth));
      // The observers have seen it: something is under the start, and every group scrolled along.
      await page.waitForFunction(() => {
        const ws = [...document.querySelectorAll(".sticky-table")];
        const lefts = ws.map(w => w.querySelector("[data-slot=table-container]").scrollLeft);
        return ws.at(-1).hasAttribute("data-under-start") && lefts.every(l => l === lefts[0]);
      });
      const moved = await scroller.evaluate(s => s.scrollLeft);
      for (const k of ["key", "title", "timer"]) assert.ok(Math.abs((await left(cells[k])) - at[k]) < 1, `${name}: ${k} stays put`);
      assert.ok(Math.abs((await left(cells.status)) - (at.status - moved)) < 1, `${name}: the middle moves`);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".sticky-table [data-slot=table-container]")].map(s => s.scrollLeft)).then(v => new Set(v).size), 1, `${name}: the groups scroll together`);
      assert.equal(await table.getAttribute("data-under-start"), "", `${name}: something under the start now`);
      // The frozen cells are opaque: what passes under them does not show (the topmost element there is theirs).
      const covering = await cells.title.evaluate(td => {
        const b = td.getBoundingClientRect();
        const hit = document.elementFromPoint(b.right - 3, b.top + b.height / 2);
        return td.contains(hit);
      });
      assert.ok(covering, `${name}: the title's cell covers what scrolls under it`);
      assert.deepEqual(await page.evaluate(scanLayout), [], `${name}: nothing overlaps, scrolled`);

      if (name === "light-standard") {
        // A sort button in the middle, focused while it is under the frozen title: brought out from under it.
        const priority = table.locator("table[data-slot=table] thead").getByRole("button", { name: /^Priorità/ });
        await priority.focus();
        const titleRight = await table.locator('table[data-slot=table] thead th[data-stick="4"]').evaluate(el => el.getBoundingClientRect().right);
        await priority.evaluate((el, edge) => new Promise(done => {
          const check = () => (el.getBoundingClientRect().left >= edge - 1 ? done() : requestAnimationFrame(check));
          check();
        }), titleRight).catch(() => {});
        const pb = await priority.boundingBox();
        assert.ok(pb.x >= titleRight - 1, `the focused button is clear of the frozen columns (${pb.x} < ${titleRight})`);
        // Tab into a frozen cell's control: the table does not jump sideways.
        // Somewhere in the middle of the sideways room (fonts and scrollbars make it a few px different per OS).
        const kept = await scroller.evaluate(s => {
          s.scrollLeft = Math.min(120, Math.floor((s.scrollWidth - s.clientWidth) / 2));
          return s.scrollLeft;
        });
        assert.ok(kept > 0, "the table has sideways room to keep");
        const star = table.locator("tbody tr").first().locator("td[data-stick='2'] button").first();
        await star.focus();
        await page.keyboard.press(TAB);
        await page.keyboard.press(`Shift+${TAB}`);
        await star.evaluate(el => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(el)))));
        const rooms = await page.evaluate(() => [...document.querySelectorAll(".sticky-table [data-sticky-scroll], .sticky-table > div")].map(s => `${s.scrollWidth - s.clientWidth}/${s.scrollLeft}`).join(" "));
        assert.equal(await scroller.evaluate(s => s.scrollLeft), kept, `a frozen control's focus leaves the scroll as it was (room/left: ${rooms})`);

        // Down the list: the header stays under the bars, lined up with the columns.
        await page.evaluate(() => document.getElementById("main").scrollBy(0, 900));
        // The strip shows once the observer has seen the header row under the bars. Waited for, not read at
        // once: with reduced motion every property still transitions for 0.01 ms, and on a loaded machine the
        // computed visibility is the old one until the next frame.
        const bar = table.locator(".sticky-table-bar");
        await bar.evaluate(el => new Promise(done => {
          const check = () => (el.closest(".sticky-table").hasAttribute("data-stuck") && getComputedStyle(el).visibility === "visible" ? done() : requestAnimationFrame(check));
          check();
        }));
        const stripKey = await bar.locator("th[data-stick='3']").evaluate(el => el.getBoundingClientRect());
        const rowKey = await cells.key.evaluate(el => el.getBoundingClientRect());
        assert.ok(Math.abs(stripKey.left - rowKey.left) < 1 && Math.abs(stripKey.width - rowKey.width) < 1, "the strip's columns line up with the rows'");
        const toolbar = await page.locator("[data-chrome=toolbar]").evaluate(el => el.getBoundingClientRect().bottom);
        const strip = await bar.evaluate(el => el.getBoundingClientRect().top);
        assert.ok(Math.abs(strip - toolbar) <= 2, `the strip sits under the filters (${strip} vs ${toolbar})`);
        // j / k: the selected row is never left under the strip.
        await page.locator("main").click({ position: { x: 5, y: 400 } });
        for (let i = 0; i < 12; i++) await page.keyboard.press("j");
        for (let i = 0; i < 6; i++) await page.keyboard.press("k");
        // Read once the page has stopped moving (the strip can show or hide as the last k scrolls up).
        await page.evaluate(() => new Promise(done => {
          const main = document.getElementById("main");
          let last = -1, still = 0;
          const tick = () => {
            const top = main.scrollTop;
            still = top === last ? still + 1 : 0;
            last = top;
            if (still >= 3) done(); else requestAnimationFrame(tick);
          };
          tick();
        }));
        const sel = await page.locator("tr[aria-selected=true]").boundingBox();
        // Under the strip while it shows, else under the table's own header row.
        const stripBottom = await table.evaluate(w => (w.hasAttribute("data-stuck") ? w.querySelector(".sticky-table-bar thead") : w.querySelector("table[data-slot=table] thead")).getBoundingClientRect().bottom);
        assert.ok(sel && sel.y >= stripBottom - 1, `the selected row is below the header (${sel?.y} < ${stripBottom})`);
        await page.evaluate(() => document.getElementById("main").scrollTo(0, 0));
      }

      await page.evaluate(AXE);
      const violations = await page.evaluate(async () =>
        (await axe.run(document.querySelector("main"), { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations.map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`)
      );
      assert.deepEqual(violations, [], `${name}: axe`);
    }
  }));
