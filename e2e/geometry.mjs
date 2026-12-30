// The geometry check (docs/design-system.md §4.5): concentric radii of nested rounded boxes, optical
// padding of controls with text, icons on the first line of text that wraps, and controls shown on hover
// only. scanGeometry runs in the page and returns what it measured out of tolerance; shared by
// e2e/geometry.test.mjs and the studio audit that also saves screenshots.

import { PAGES as SWEEP_PAGES, settle, still } from "./visual-sweep.mjs";

/** Opens what `trigger` names and waits for `open`; a page without that trigger (a narrow width) is scanned as it is. */
const opens = (trigger, open, hasText) => async page => {
  const t = page.locator(trigger, hasText ? { hasText } : {}).first();
  if (!(await t.isVisible())) return;
  await t.click();
  await page.locator(open).first().waitFor();
};
/** The page as it is, the People selection it remembered for the tab forgotten (the next page loads without it). */
const forgetPeople = page => page.evaluate(() => sessionStorage.removeItem("ikl-people"));
const MOD = process.platform === "darwin" ? "Meta" : "Control";
/** Runs a command of the palette by its (Italian) name and waits for what it opens. */
const command = name => async page => {
  await page.keyboard.press(`${MOD}+k`);
  await page.locator('[role="dialog"]').first().waitFor();
  await page.keyboard.type(name);
  await page.getByRole("option", { name: new RegExp("^" + name) }).first().click();
  // The palette ("Cerca") gives way to what the command opens.
  await page.getByRole("dialog", { name: "Cerca", exact: true }).waitFor({ state: "hidden" });
  await page.locator('[role="dialog"], [role="alertdialog"]').first().waitFor();
};
/**
 * A timer running on `key` (started from its button once; the pages after it show it running). Started from
 * the catalogue, which always lists it (what the dashboard shows depends on the hour), then back where it was.
 */
const timerOn = key => async page => {
  const pause = page.getByRole("button", { name: "Metti in pausa timer " + key }).first();
  if (await pause.isVisible()) return;
  const back = page.url();
  const away = new URL(back).pathname !== "/issues";
  if (away) {
    await page.goto(new URL("/issues", back).href);
    await settle(page);
  }
  await page.getByRole("button", { name: "Avvia timer " + key }).first().click();
  const ask = page.locator('[role="alertdialog"]').first();
  if ((await Promise.race([ask.waitFor().then(() => "ask"), pause.waitFor().then(() => "on")])) === "ask")
    await ask.getByRole("button", { name: /^(Da adesso|Cambia)$/ }).first().click();
  await pause.waitFor();
  if (away) {
    await page.goto(back);
    await settle(page);
  }
};
/**
 * The surfaces the check walks: every page of the visual sweep (Settings and the Store included), the
 * menus, popovers and dialogs they open, the notification tabs, and last the states a timer brings (the
 * sidebar's timer card, the tab bar's timer, the dialog of a second timer). The login page is scanned
 * apart, in a context with no session (geometry.test.mjs).
 */
export const PAGES = [
  ...SWEEP_PAGES,
  ["menu-board-view", "/board", opens('main [data-slot="dropdown-menu-trigger"]', '[role="menu"]')],
  // The Board's People filter (oversight): its popover, the board with someone picked (Me: no tracker call),
  // and on a phone the sheet it opens from the header's ⋯.
  ["popover-board-people", "/board", opens('main button[aria-label^="Mostra le issue"]', '[data-slot="popover-content"]')],
  // The people picked follow the tab (sessionStorage): forgotten again, or every later page shows them.
  ["board-people", "/board?who=1:mrossi", forgetPeople],
  ["sheet-board-people", "/board", async page => {
    const more = page.locator('main button[aria-label="Altro"]').first();
    if (!(await more.isVisible())) return;
    await more.click();
    await page.getByRole("menuitem", { name: /^Persone/ }).click();
    await page.locator('[role="dialog"]').first().waitFor();
  }],
  // The same People filter on the Issues list: its popover (a sheet on a phone) beside Filters, and the list
  // with someone picked (Me: no tracker call), its chips under the filters.
  ["popover-issues-people", "/issues", async page => {
    const t = page.locator('main button[aria-label^="Mostra le issue"]').first();
    if (!(await t.isVisible())) return;
    await t.click();
    await page.locator('[data-slot="popover-content"], [role="dialog"]').first().waitFor();
  }],
  ["issues-people", "/issues?who=1:mrossi", forgetPeople],
  ["select-sort", "/issues", opens('main [data-slot="select-trigger"]', '[role="listbox"]')],
  ["popover-filters", "/issues", opens('main [data-slot="popover-trigger"]', '[data-slot="popover-content"]', /^(Filtri|Filters)/)],
  ["menu-account", "/", opens('aside [data-slot="dropdown-menu-trigger"]', '[role="menu"]')],
  ["menu-issue-row", "/issues", opens('main [data-slot="dropdown-menu-trigger"]', '[role="menu"]')],
  ["menu-timesheet", "/timesheet", opens('main [data-slot="dropdown-menu-trigger"]', '[role="menu"]')],
  ["menu-todos", "/todos", opens('main [data-slot="dropdown-menu-trigger"]', '[role="menu"]')],
  ["popover-dashboard", "/", opens('main [data-slot="popover-trigger"]', '[data-slot="popover-content"]')],
  ["mobile-more", "/", opens('nav button:has-text("Altro")', '[role="dialog"]')],
  ["dialog-close-day", "/", command("Chiudi la giornata")],
  ["focus-mode", "/", command("Modalità focus")],
  ["dialog-new-idea", "/", command("Nuova idea")],
  ["dialog-quick-start", "/", command("Avvia timer…")],
  ["notes-new", "/notes/new"],
  ["notes-trash", "/notes/trash"],
  ["not-found", "/nope-404"],
  ["notifications-following", "/notifications?tab=followed"],
  ["notifications-chats", "/notifications?tab=chats"],
  ["notifications-todos", "/notifications?tab=todos"],
  ["timer-running", "/", timerOn("LONG-1000")],
  ["timer-running-issues", "/issues"],
  ["dialog-parallel", "/issues", async page => {
    await timerOn("LONG-1000")(page);
    await page.getByRole("button", { name: "Avvia timer LONG-1001" }).first().click();
    await page.locator('[role="alertdialog"]').first().waitFor();
  }],
];

/** Visits one page (and its action) and scans it. */
export async function scanPage(page, base, [, path, action]) {
  await page.goto(base + path);
  await settle(page);
  if (action) {
    await action(page);
    await still(page);
  }
  return page.evaluate(scanGeometry);
}

/** Runs in the page: what is out of tolerance. Self-contained (page.evaluate). */
export function scanGeometry() {
  const TOL = 1;
  const found = [];
  const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
  const root = dialog ?? document.body;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const FLOOR = 0.1875 * rem; // rounded-xs
  const px = v => parseFloat(v) || 0;
  const alpha = c => {
    if (!c || c === "transparent") return 0;
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return 1;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length > 3 ? parseFloat(parts[3]) : 1;
  };
  const shown = el => {
    if (el.closest(".sr-only, [hidden], [inert], [aria-hidden='true']")) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.visibility === "hidden" || st.opacity === "0" || st.display === "none") return false;
    }
    return true;
  };
  const edges = st => ({ t: px(st.borderTopWidth), r: px(st.borderRightWidth), b: px(st.borderBottomWidth), l: px(st.borderLeftWidth) });
  /** A fill, a border or a shadow (an inset ring too): an edge of its own. */
  const painted = st => {
    if (alpha(st.backgroundColor) > 0.02 || st.backgroundImage !== "none") return true;
    const e = edges(st);
    if ((e.t && alpha(st.borderTopColor) > 0.02 && st.borderTopStyle !== "none") || (e.l && alpha(st.borderLeftColor) > 0.02 && st.borderLeftStyle !== "none")) return true;
    return st.boxShadow !== "none";
  };
  /** The radii as drawn: percentages resolved, scaled down when they overlap (CSS's own rule). */
  const radii = (st, r) => {
    const one = (v, side) => {
      const first = String(v).split(" ")[0];
      return first.endsWith("%") ? (parseFloat(first) / 100) * side : px(first);
    };
    let tl = one(st.borderTopLeftRadius, r.width), tr = one(st.borderTopRightRadius, r.width);
    let br = one(st.borderBottomRightRadius, r.width), bl = one(st.borderBottomLeftRadius, r.width);
    const f = Math.min(1, r.width / (tl + tr || 1), r.width / (bl + br || 1), r.height / (tl + bl || 1), r.height / (tr + br || 1));
    return { tl: tl * f, tr: tr * f, br: br * f, bl: bl * f };
  };
  const GEOM = /^(?:rounded|p[xytrbl]?-|h-|size-|min-h-|border(?:-[0-9xytrbl])?$|gap-|has-|coarse:after:size)/;
  const sig = el => {
    const attrs = ["data-slot", "data-variant", "data-size", "role", "data-surface"].map(a => (el.getAttribute(a) ? "[" + a + "=" + el.getAttribute(a) + "]" : "")).join("");
    const cls = (typeof el.className === "string" ? el.className : "").split(/\s+/).filter(c => GEOM.test(c)).sort().slice(0, 8).join(" ");
    return (el.tagName.toLowerCase() + attrs + (cls ? " " + cls : "")).trim();
  };
  const path = el => {
    const parts = [];
    for (let e = el; e && e !== document.body && e.parentElement; e = e.parentElement) {
      const tag = e.tagName.toLowerCase();
      const same = [...e.parentElement.children].filter(c => c.tagName === e.tagName);
      parts.unshift(same.length > 1 ? tag + ":nth-of-type(" + (same.indexOf(e) + 1) + ")" : tag);
    }
    return "body > " + parts.join(" > ");
  };
  const label = el => (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);
  const box = r => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  const all = [...root.querySelectorAll("*")].filter(el => !(el instanceof SVGElement) && el.tagName !== "IFRAME");

  // 1. Concentric radii: each painted box against its nearest painted ancestor, corner by corner.
  const info = new Map();
  const boxed = st => {
    if (alpha(st.backgroundColor) > 0.02 || st.backgroundImage !== "none" || st.boxShadow !== "none") return true;
    const e = edges(st);
    return e.t > 0 && e.r > 0 && e.b > 0 && e.l > 0 && alpha(st.borderTopColor) > 0.02 && st.borderTopStyle !== "none";
  };
  // An interactive box with a radius counts even with no edge at rest: its hover, focus or chosen
  // fill is drawn with that radius (a menu item, a ghost button, the dialog's close).
  const INTERACTIVE = 'button, a[href], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="tab"], [role="radio"]';
  for (const el of all) {
    const st = getComputedStyle(el);
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const rad = radii(st, r);
    const isBoxed = boxed(st);
    const state = !isBoxed && el.matches(INTERACTIVE) && Math.max(rad.tl, rad.tr, rad.br, rad.bl) > 0.5;
    if (!isBoxed && !state) continue;
    info.set(el, { st, r, rad, e: edges(st), boxed: isBoxed, state });
  }
  const CORNERS = [["tl", "l", "t"], ["tr", "r", "t"], ["br", "r", "b"], ["bl", "l", "b"]];
  for (const [el, inner] of info) {
    let outerEl = el.parentElement;
    while (outerEl && outerEl !== root.parentElement && !info.get(outerEl)?.boxed) outerEl = outerEl.parentElement;
    if (!outerEl || !info.get(outerEl)?.boxed) continue;
    const outer = info.get(outerEl);
    // Clipped by the outer box, or by a box between them with a radius of its own (a bar's clipping layer).
    let clips = outer.st.overflowX !== "visible" || outer.st.overflowY !== "visible";
    for (let e = el.parentElement; !clips && e && e !== outerEl; e = e.parentElement) {
      const es = getComputedStyle(e);
      if ((es.overflowX !== "visible" || es.overflowY !== "visible") && px(es.borderTopLeftRadius) > 0) clips = true;
    }
    const clipSlack = clips ? 1.5 : 0;
    for (const [c, sx, sy] of CORNERS) {
      const ro = outer.rad[c];
      if (ro < 2) continue;
      const gx = sx === "l" ? inner.r.left - (outer.r.left + outer.e.l) : outer.r.right - outer.e.r - inner.r.right;
      const gy = sy === "t" ? inner.r.top - (outer.r.top + outer.e.t) : outer.r.bottom - outer.e.b - inner.r.bottom;
      if (gx < -0.5 || gy < -0.5 || gx >= ro || gy >= ro) continue; // not in the corner, or past the exception
      const g = Math.max(0, (gx + gy) / 2);
      if (clips && g < 0.5 + clipSlack) continue; // flush and clipped by the outer curve
      const b = (outer.e[sx] + outer.e[sy]) / 2;
      const maxOwn = Math.min(inner.r.width, inner.r.height) / 2;
      const expected = Math.min(maxOwn, Math.max(FLOOR, ro / 2, ro - b - g));
      const actual = inner.rad[c];
      const tol = TOL + (Number.isInteger(expected * 4) ? 0 : 0.5);
      if (Math.abs(actual - expected) > tol)
        found.push({ kind: "radius", state: inner.state, corner: c, sig: sig(el), outer: sig(outerEl), path: path(el), outerPath: path(outerEl), text: label(el), outerR: +ro.toFixed(2), border: +b.toFixed(2), gap: +g.toFixed(2), gx: +gx.toFixed(2), gy: +gy.toFixed(2), expected: +expected.toFixed(2), actual: +actual.toFixed(2), off: +(actual - expected).toFixed(2), box: box(outer.r) });
    }
  }

  // Probes in an element's own font: its cap height, its line height and its baseline.
  const metrics = host => {
    const cap = document.createElement("span");
    cap.style.cssText = "position:absolute;visibility:hidden;width:0;height:1cap;";
    const lh = document.createElement("span");
    lh.style.cssText = "position:absolute;visibility:hidden;width:0;height:1lh;";
    const base = document.createElement("span");
    base.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline;";
    host.append(cap, lh);
    host.insertBefore(base, host.firstChild);
    const fs = px(getComputedStyle(host).fontSize);
    const m = { cap: cap.getBoundingClientRect().height || 0.727 * fs, lh: lh.getBoundingClientRect().height, baseline: base.getBoundingClientRect().bottom, fs };
    cap.remove();
    lh.remove();
    base.remove();
    return m;
  };
  const textNodes = el => {
    const out = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim() || n.parentElement.closest("svg, .sr-only")) continue;
      if (!shown(n.parentElement)) continue;
      out.push(n);
    }
    return out;
  };
  const rectsOf = nodes =>
    nodes.flatMap(n => {
      const range = document.createRange();
      range.selectNodeContents(n);
      return [...range.getClientRects()].filter(r => r.width > 0.5);
    });

  // 2. Optical padding of controls with text: side space = space above the cap height. What stands at
  // either end is text, or a glyph (an icon, a dot, a key cap, a count pill): a glyph sits as far from
  // the edge as from the top and bottom; text by the cap height (plus the curve's share on a pill).
  const drawn = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.visibility === "hidden" || st.opacity === "0" || st.display === "none") return false;
    }
    return !el.closest(".sr-only");
  };
  const CONTROLS = 'button, a[data-slot="button"], [role="tab"], [role="radio"], [data-surface="chip"]';
  for (const el of root.querySelectorAll(CONTROLS)) {
    // A key cap (Kbd) is a glyph, square and centred, not a padded label. The sidebar's search row keeps
    // the rail's icon column (an icon never moves when the rail folds), like the rows under it.
    // A text link (Button's link variant) has no box: no side padding to judge.
    if (!shown(el) || el.matches("kbd, [data-anchor='search'], [data-variant='link']") || el.closest('[role="menu"], [role="listbox"], table')) continue;
    const st = getComputedStyle(el);
    const ghost = el.getAttribute("data-slot") === "button";
    if (!painted(st) && !ghost) continue;
    const r = el.getBoundingClientRect();
    const e = edges(st);
    const inner = { left: r.left + e.l, right: r.right - e.r, top: r.top + e.t, bottom: r.bottom - e.b };
    // A square (or round) control with its content centred is a glyph, like an icon button (the tab
    // bar's timer with its time inside): centred, not padded.
    if (Math.abs(r.width - r.height) < 1 && (st.justifyContent === "center" || st.textAlign === "center")) continue;
    // Only a control of one line in its own box: a big row button (a card, a list row) is not a control.
    if (inner.bottom - inner.top > 3 * px(st.fontSize) + 4) continue;
    const items = [];
    let truncated = false;
    const visit = node => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) {
          if (!c.textContent.trim() || !drawn(c.parentElement)) continue;
          const range = document.createRange();
          range.selectNodeContents(c);
          for (const q of range.getClientRects()) if (q.width > 0.5) items.push({ text: true, host: c.parentElement, left: Math.max(q.left, inner.left), right: Math.min(q.right, inner.right), top: q.top, bottom: q.bottom });
          continue;
        }
        if (c.nodeType !== 1 || !drawn(c) || c.matches(".sr-only")) continue;
        const cs = getComputedStyle(c);
        if (c.scrollWidth > c.clientWidth + 1 && cs.overflowX !== "visible") truncated = true;
        const q = c.getBoundingClientRect();
        if (c instanceof SVGElement || (painted(cs) && c !== el) || (!c.textContent.trim() && q.width >= 3)) items.push({ text: false, left: q.left, right: q.right, top: q.top, bottom: q.bottom });
        else visit(c);
      }
    };
    visit(el);
    const texts = items.filter(i => i.text);
    if (!texts.length) continue;
    const top = Math.min(...texts.map(q => q.top));
    if (texts.some(q => q.top - top > 2)) continue; // wraps: rule 4, not here
    const m = metrics(texts[0].host);
    const capTop = m.baseline - m.cap;
    const above = capTop - inner.top;
    const below = inner.bottom - m.baseline;
    // Text anchored at the box's top (a calendar day's number over its content: its line box far nearer
    // the top than the bottom): the start matches the space above it; the end is the content's.
    const lineBottom = Math.max(...texts.map(q => q.bottom));
    const anchored = inner.bottom - lineBottom - (top - inner.top) > 8;
    const vertical = anchored ? above : (above + below) / 2;
    const first = items.reduce((a, b) => (b.left < a.left ? b : a));
    const last = items.reduce((a, b) => (b.right > a.right ? b : a));
    const startSide = first.left - inner.left;
    const endSide = inner.right - last.right;
    const rad = radii(st, r);
    // A round end (a pill, the outer end of a connected part) takes the curve's share: r·(1 − π/4).
    // A chosen part of a connected group is round but keeps its rest padding (no shift on a choice).
    const chosenPart = el.matches('[aria-checked="true"], [aria-pressed="true"]') && el.parentElement?.classList.contains("connected");
    // In a column (connected-column) every part keeps the plain padding, so the labels start on one line.
    const inColumn = !!el.parentElement?.classList.contains("connected") && getComputedStyle(el.parentElement).flexDirection === "column";
    const roundStart = inColumn ? false : chosenPart ? el === el.parentElement.firstElementChild : Math.min(rad.tl, rad.bl) >= r.height / 2 - 0.5;
    const roundEnd = inColumn ? false : chosenPart ? el === el.parentElement.lastElementChild : Math.min(rad.tr, rad.br) >= r.height / 2 - 0.5;
    const pill = roundStart && roundEnd;
    const curveOf = round => (round ? (r.height / 2) * (1 - Math.PI / 4) : 0);
    const glyphSpace = q => ((q.top - inner.top) + (inner.bottom - q.bottom)) / 2;
    const wantStart = first.text ? vertical + curveOf(roundStart) : glyphSpace(first);
    const wantEnd = last.text ? vertical + curveOf(roundEnd) : glyphSpace(last);
    const centred = st.justifyContent === "center" || st.textAlign === "center";
    // Stretched by its container (a full-width button): what is stretched is not judged.
    if (centred && startSide > wantStart + 2 && endSide > wantEnd + 2 && Math.abs(startSide - endSide) < 2) continue;
    const startAligned = !centred && st.justifyContent !== "space-between" && endSide > wantEnd + 2 && r.width > 160;
    const offStart = startSide - wantStart;
    // A part in a column is as wide as its group with the label at its start: room left at the end is
    // the column's, but a label may still not run into the end padding.
    const offEnd = truncated || startAligned || anchored ? 0 : inColumn ? Math.min(0, endSide - wantEnd) : endSide - wantEnd;
    const tol = TOL + 0.5;
    if (Math.abs(offStart) > tol || Math.abs(offEnd) > tol)
      found.push({ kind: "padding", sig: sig(el), path: path(el), text: label(el), h: +r.height.toFixed(2), border: e.l, cap: +m.cap.toFixed(2), lh: +m.lh.toFixed(2), above: +above.toFixed(2), below: +below.toFixed(2), start: +startSide.toFixed(2), end: +endSide.toFixed(2), wantStart: +wantStart.toFixed(2), wantEnd: +wantEnd.toFixed(2), lead: !first.text, trail: !last.text, pill, off: +(Math.abs(offStart) > Math.abs(offEnd) ? offStart : offEnd).toFixed(2), box: box(r) });
  }

  // 3. An icon beside text that wraps: on the first line.
  for (const el of all) {
    const st = getComputedStyle(el);
    if (!(st.display.includes("flex") || st.display.includes("grid"))) continue;
    const kids = [...el.children];
    const iconKid = kids.find(k => {
      if (k instanceof SVGElement) return true;
      // A picture (an avatar, a tile, the brand mark) is not an icon of the text: list canon centres it.
      if (k.matches('[data-surface="picture"]') || k.querySelector('[data-surface="picture"]')) return false;
      const r = k.getBoundingClientRect();
      return k.children.length === 1 && k.firstElementChild instanceof SVGElement && !k.textContent.trim() && r.width <= 32 && r.height <= 32;
    });
    if (!iconKid || iconKid.getBoundingClientRect().width < 1) continue;
    const textKid = kids.find(k => k !== iconKid && !(k instanceof SVGElement) && k.textContent.trim());
    if (!textKid || !shown(textKid)) continue;
    const nodes = textNodes(textKid);
    const rects = rectsOf(nodes);
    if (rects.length < 2) continue;
    const firstTop = Math.min(...rects.map(r => r.top));
    const lines = [...new Set(rects.map(r => Math.round(r.top)))];
    if (lines.length < 2 || !rects.some(r => r.top - firstTop > 3)) continue;
    const ir = (iconKid instanceof SVGElement ? iconKid : iconKid.firstElementChild).getBoundingClientRect();
    const tlh = px(getComputedStyle(nodes[0].parentElement).lineHeight) || 1.4 * px(getComputedStyle(nodes[0].parentElement).fontSize);
    if (ir.height > 1.3 * tlh) continue; // a mark spanning the lines (a logo, an avatar), not an icon of the first line
    if (ir.left > textKid.getBoundingClientRect().left + 1 && ir.top > firstTop + 2 * px(st.fontSize)) continue; // not beside the first line
    const first = rects.filter(r => r.top - firstTop < 2);
    const lineCy = Math.min(...first.map(r => r.top)) / 2 + Math.max(...first.map(r => r.bottom)) / 2;
    const iconCy = (ir.top + ir.bottom) / 2;
    // Wrapping text (one text run on two lines or more), or a stack of lines (a title over a subtitle).
    const wraps = nodes.some(n => {
      const range = document.createRange();
      range.selectNodeContents(n);
      const tops = new Set([...range.getClientRects()].filter(q => q.width > 0.5).map(q => Math.round(q.top)));
      return tops.size > 1;
    });
    // Beside a stack of lines (a title over its subtitle), a control at the row's end is centred on the
    // row (list canon); only an icon of the text goes to the first line.
    const control = iconKid.matches("button, a, [role='button']") || !!iconKid.querySelector("button, a");
    if (!wraps && control) continue;
    if (Math.abs(iconCy - lineCy) > TOL + 0.5)
      found.push({ kind: wraps ? "icon-line" : "icon-stack", sig: sig(el), path: path(el), text: label(textKid), lines: lines.length, off: +(iconCy - lineCy).toFixed(2), box: box(el.getBoundingClientRect()) });
  }

  // 5. Connected parts, segmented lists and tracks (§4.6): the gap token, outer and inner corners.
  const INNER = 0.25 * rem; // rounded-inner
  const LARGE = 0.625 * rem; // rounded-xl, a segmented list's outer corners
  const near = (a, b, tol = 0.75) => Math.abs(a - b) <= tol;
  const kids = el => [...el.children].filter(c => shown(c));
  for (const group of root.querySelectorAll(".connected")) {
    if (!shown(group)) continue;
    const parts = kids(group);
    const column = getComputedStyle(group).flexDirection === "column";
    parts.forEach((p, i) => {
      const r = p.getBoundingClientRect();
      const rad = radii(getComputedStyle(p), r);
      const full = r.height / 2 - 0.5;
      const chosen = p.matches('[aria-checked="true"], [aria-pressed="true"]');
      const problems = [];
      const next = parts[i + 1]?.getBoundingClientRect();
      if (next && near(next.top, r.top, 2) && !near(next.left - r.right, 2)) problems.push("gap " + (next.left - r.right).toFixed(2));
      const startRound = i === 0 || chosen, endRound = i === parts.length - 1 || chosen;
      if (column) {
        if (next && (!near(next.top - r.bottom, 2) || !near(next.left, r.left) || !near(next.right, r.right))) problems.push("column gap " + (next.top - r.bottom).toFixed(2));
        if (startRound ? Math.min(rad.tl, rad.tr) < full : !near(rad.tl, INNER) || !near(rad.tr, INNER)) problems.push("top corners " + rad.tl.toFixed(2));
        if (endRound ? Math.min(rad.bl, rad.br) < full : !near(rad.bl, INNER) || !near(rad.br, INNER)) problems.push("bottom corners " + rad.bl.toFixed(2));
        if (problems.length) found.push({ kind: "connected", sig: sig(p), path: path(p), text: label(p), detail: problems.join(", "), off: 1, box: box(r) });
        return;
      }
      if (startRound ? Math.min(rad.tl, rad.bl) < full : !near(rad.tl, INNER) || !near(rad.bl, INNER)) problems.push("start corners " + rad.tl.toFixed(2));
      if (endRound ? Math.min(rad.tr, rad.br) < full : !near(rad.tr, INNER) || !near(rad.br, INNER)) problems.push("end corners " + rad.tr.toFixed(2));
      if (problems.length) found.push({ kind: "connected", sig: sig(p), path: path(p), text: label(p), detail: problems.join(", "), off: 1, box: box(r) });
    });
  }
  for (const list of root.querySelectorAll(".segmented")) {
    if (!shown(list)) continue;
    const items = kids(list);
    items.forEach((it, i) => {
      const r = it.getBoundingClientRect();
      const rad = radii(getComputedStyle(it), r);
      const top = i === 0 ? LARGE : INNER, bottom = i === items.length - 1 ? LARGE : INNER;
      const problems = [];
      if (!near(rad.tl, top) || !near(rad.tr, top)) problems.push("top corners " + rad.tl.toFixed(2) + " want " + top.toFixed(2));
      if (!near(rad.bl, bottom) || !near(rad.br, bottom)) problems.push("bottom corners " + rad.bl.toFixed(2) + " want " + bottom.toFixed(2));
      const next = items[i + 1]?.getBoundingClientRect();
      if (next && !near(next.top - r.bottom, 2)) problems.push("gap " + (next.top - r.bottom).toFixed(2));
      if (problems.length) found.push({ kind: "segmented", sig: sig(it), path: path(it), text: label(it), detail: problems.join(", "), off: 1, box: box(r) });
    });
  }
  for (const track of root.querySelectorAll('[data-slot="track"]')) {
    if (!shown(track)) continue;
    const active = track.querySelector('[data-slot="track-active"]');
    const rest = track.querySelector('[data-slot="track-rest"]');
    if (!active || !rest) continue;
    const a = active.getBoundingClientRect(), b = rest.getBoundingClientRect();
    const problems = [];
    if (!near(b.left - a.right, 4)) problems.push("gap " + (b.left - a.right).toFixed(2));
    // No stop dot (§4.6): at the end of a goal it read as the goal reached.
    if (rest.querySelector('[data-slot="track-stop"]')) problems.push("stop dot at the end");
    const ar = radii(getComputedStyle(active), a), br = radii(getComputedStyle(rest), b);
    if (!near(ar.tr, Math.min(INNER, a.height / 2)) || !near(br.tl, Math.min(INNER, b.height / 2))) problems.push("inner ends " + ar.tr.toFixed(2) + "/" + br.tl.toFixed(2));
    if (problems.length) found.push({ kind: "track", sig: sig(track), path: path(track), text: "", detail: problems.join(", "), off: 1, box: box(track.getBoundingClientRect()) });
  }

  // 4. Controls hidden at rest in a row that shows: on hover only.
  for (const el of root.querySelectorAll('button, a[href], [role="button"]')) {
    if (el.closest(".sr-only, [hidden], [inert], [aria-hidden='true']")) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    let hidden = null;
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.display === "none") { hidden = null; break; }
      if (st.opacity === "0" || st.visibility === "hidden") { hidden = e; }
    }
    if (!hidden) continue;
    const row = hidden.parentElement;
    if (!row || !shown(row)) continue;
    found.push({ kind: "hover-only", sig: sig(el), path: path(el), text: label(el), box: box(r) });
  }
  return found;
}
