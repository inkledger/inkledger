import { createHash } from "node:crypto";
import { DOWNLOAD_LARGE_MAX_BYTES, FRAME_LIMITS, MODULES_RUN_PATH, PICTURE_MAX_BYTES } from "@contracts/modules";

/**
 * A framed module's document: sandboxed (opaque origin: no cookie, storage or
 * DOM of the app), scripts only by hash or from the module code route, no
 * network at all. Served, not srcdoc: srcdoc would inherit the app's policy.
 * No nonce: the page can read it, a frame it nests inherits this policy, and
 * imports carry it to any address.
 */
export const frameCsp = (origin: string, scriptHashes: readonly string[]) =>
  [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${scriptHashes.join(" ")} ${origin}${MODULES_RUN_PATH}/`,
    "worker-src blob:",
    "img-src blob: data:",
    "media-src blob:",
    "style-src 'unsafe-inline'",
    "font-src data:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");

/**
 * Before every file of a framed module's code, on its first line (the module's
 * lines keep their numbers): a frame the module nests runs its code without
 * the bootstrap, so the code itself takes the peer connections away (the
 * policy governs none of their traffic).
 */
export const CODE_PRELUDE =
  'for(const k of["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCSessionDescription","RTCIceCandidate"])try{Object.defineProperty(globalThis,k,{value:undefined,writable:false,configurable:false})}catch{};';

/** A framed module's file as served (and pinned by its hash). */
export const framedCode = (body: Buffer) => Buffer.concat([Buffer.from(CODE_PRELUDE), body]);

// "<" escaped: nothing in the JSON can close its script element.
const LT = "\\" + "u003c";
const inlineJson = (v: unknown) => JSON.stringify(v).replace(/</g, LT);

/**
 * What runs in the frame before the module: no peer connections, popups or
 * print; Worker shimmed to work in an opaque frame; the host API rebuilt over
 * messages to the parent. Says ready, gets its role, then imports the entry.
 */
export const BOOTSTRAP = `const V = 1;
// What the host holds this frame to.
const LIMITS = ${JSON.stringify(FRAME_LIMITS)};
const quiet = () => {};
const abs = (u) => new URL(u, location.href).href;
const report = (e) => console.error("[module]", e);
const safe = (fn, ...a) => { try { fn(...a); } catch (e) { report(e); } };
// Defence in depth (the policy already allows no network): no peer connections, popups or print dialogs.
for (const k of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"]) {
  try { Object.defineProperty(window, k, { value: undefined, writable: false, configurable: false }); } catch { /* not there */ }
}
for (const [k, value] of [["open", () => null], ["print", quiet]]) {
  try { Object.defineProperty(window, k, { value, writable: false, configurable: false }); } catch { /* kept */ }
}
// A module worker fails in an opaque frame: a classic blob worker imports the
// code instead, holding what was posted to it until the code is there. The code's address lapses while
// the frame lives on: a worker made later that can't fetch it asks here (CODE) for one made now, once.
const NativeWorker = window.Worker;
const CODE = "ikl:code";
const stub = (u) => "const K=" + JSON.stringify(CODE) + ",q=[];let lost=null;const fail=err=>setTimeout(()=>{throw err});" +
  "const h=e=>{const u=lost&&e.data?e.data[K]:undefined;if(u===undefined)return void q.push(e);const err=lost;lost=null;if(u)go(u,fail);else fail(err)};addEventListener('message',h);" +
  "const go=(u,no)=>import(u).then(()=>{removeEventListener('message',h);for(const e of q)dispatchEvent(new MessageEvent('message',{data:e.data,ports:[...e.ports]}))},no);" +
  "go(" + JSON.stringify(u) + ",err=>{if(!(err instanceof TypeError))return fail(err);lost=err;postMessage({[K]:true})});";
// The same file of this module's code under a token made now; null when there is none.
const RUN = "${MODULES_RUN_PATH}/";
const renewed = (href) => {
  const at = href.indexOf(RUN);
  if (at < 0) return Promise.resolve(null);
  const from = at + RUN.length;
  return call("code.token").then((t) => (t ? href.slice(0, from) + t + href.slice(href.indexOf("/", from)) : null), () => null);
};
if (NativeWorker) {
  window.Worker = class Worker extends NativeWorker {
    constructor(url, options) {
      const href = abs(String(url));
      if (!/^https?:/.test(href)) return void super(url, options);
      super(URL.createObjectURL(new Blob([stub(href)], { type: "text/javascript" })), options && options.name ? { name: options.name } : undefined);
      // Before any listener of the module's: it never hears the question.
      const asked = (e) => {
        if (!e.data || e.data[CODE] !== true) return;
        e.stopImmediatePropagation();
        this.removeEventListener("message", asked);
        void renewed(href).then((u) => super.postMessage({ [CODE]: u }));
      };
      this.addEventListener("message", asked);
    }
  };
}

// The host API over messages to the parent; nothing synchronous.
let seq = 0;
let started = false;
let activate = null;
let hitFocus = null;
let hitDrag = null;
let onView = null;
let unmount = null;
// The module's runtime frame gone (or never made): told once, to every listener, late ones too.
let runtimePort = null;
let runtimeGone = false;
const goneFns = new Set();
const runtimeIsGone = () => {
  if (runtimeGone) return;
  runtimeGone = true;
  if (runtimePort) runtimePort.close();
  for (const f of [...goneFns]) safe(f);
  goneFns.clear();
};
const pending = new Map();
const pushes = new Map();
const waitingViews = [];
// The host's window as it was before the module ran: module code may replace window.parent, never this.
const up = parent;
const send = (m, transfer) => up.postMessage(Object.assign({ v: V }, m), "*", transfer || []);
// The person's real gestures in this frame, told the host over a port the module's code never gets (it
// comes before the module loads); what this uses is held here, so a prototype patched later changes nothing.
let own = null;
const portPost = MessagePort.prototype.postMessage;
const apply = Reflect.apply;
// How many it told: each call says, and the host holds it until those reports are in (no order between port and window).
let told = 0;
const tell = (kind) => { if (own) { told++; apply(portPost, own, [kind]); } };
addEventListener("pointerdown", (e) => { if (e.isTrusted) tell("pointer"); }, true);
// Tab said apart: the focus leaving for the next frame is the keyboard's.
addEventListener("keydown", (e) => { if (e.isTrusted) tell(e.key === "Tab" ? "tab" : "key"); }, true);
// Its window took the focus (from another frame too, which the page sees nothing of): not a gesture, never counted.
addEventListener("focus", (e) => { if (e.isTrusted && own) apply(portPost, own, ["focus"]); });
// Over the host's picture cap (its message cap leaves room for the rest): refused here, never unanswered.
const MAX_BYTES = ${PICTURE_MAX_BYTES};
// A film to save crosses as a Blob handle, up to its own cap.
const LARGE_MAX_BYTES = ${DOWNLOAD_LARGE_MAX_BYTES};
const big = (x, blobMax) => x != null && ((x instanceof Blob && x.size > blobMax) || ((x instanceof ArrayBuffer || ArrayBuffer.isView(x)) && x.byteLength > MAX_BYTES));
const call = (m, a, transfer) => new Promise((resolve, reject) => {
  const blobMax = m === "download.large" ? LARGE_MAX_BYTES : MAX_BYTES;
  if ((a || []).some((x) => big(x, blobMax))) return reject(new Error(m + ": too big to send"));
  const id = ++seq;
  pending.set(id, { resolve, reject });
  send({ t: "call", id, m, a: a || [], g: told }, transfer);
});
const fire = (m, a, transfer) => void call(m, a, transfer).catch(report);
// A picture's alpha, scaled to the host's longest side: the overlay's shape for the host's hit test.
const alphaMask = (pic) => {
  const k = Math.min(1, LIMITS.maskSide / Math.max(pic.width, pic.height, 1));
  const w = Math.max(1, Math.round(pic.width * k)), h = Math.max(1, Math.round(pic.height * k));
  const c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const g = c.getContext("2d");
  g.drawImage(pic, 0, 0, w, h);
  const rgba = g.getImageData(0, 0, w, h).data;
  const alpha = new Uint8Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
  return { kind: "mask", w, h, alpha };
};
// Storage, session and files at the host's pace (a little under it here, the clocks differ): a burst
// waits here, first come first served, instead of being refused there. With room it goes at once, in
// the same turn: what a cleanup asks for leaves before the frame says it is done.
const pacer = ([perSecond, burst]) => {
  const rate = perSecond * 0.875;
  // The frame's monotonic clock: a wall clock set back would hold every call for as long.
  let tokens = burst, at = performance.now();
  const waiting = [];
  const serve = () => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + ((now - at) / 1000) * rate);
    at = now;
    while (waiting.length && tokens >= 1) { tokens -= 1; waiting.shift()(); }
    if (waiting.length) setTimeout(serve, Math.ceil(((1 - tokens) / rate) * 1000));
  };
  return (run) => { if (waiting.push(run) === 1) serve(); };
};
// One for each method the host counts apart (every kind of write takes one turn).
const writePace = pacer(LIMITS.write), readPace = pacer(LIMITS.read), getPace = pacer(LIMITS.read);
const sessionPace = pacer(LIMITS.read), sessionWritePace = pacer(LIMITS.write), filePace = pacer(LIMITS.files);
// Refused all the same (a message held up on the way, too many calls at once): again after a moment.
const paced = (pace, m, a) => new Promise((resolve, reject) => {
  const go = (tries) => pace(() => call(m, a).then(resolve, (e) => {
    if (tries >= 3 || !e || (e.message !== "rate-limited" && e.message !== "busy")) reject(e);
    else setTimeout(() => go(tries + 1), 300);
  }));
  go(0);
});
const written = (m, a) => paced(writePace, m, a);
// One write per key at a time; those waiting their turn merge: a set or delete, the latest wins;
// an update joins the batch, its change applied in order over one read and one conditional write.
const writeKeys = new Map();
const runWrite = async (key, items) => {
  const last = items[items.length - 1];
  await (last.del ? written("storage.delete", [key]) : written("storage.set", [key, last.value]));
  for (const w of items) w.resolve();
};
const runUpdates = async (key, items) => {
  let r = await paced(readPace, "storage.read", [key]);
  for (let i = 0; i < 8; i++) {
    let value = r.value;
    const outs = items.map((w) => { try { value = w.change(value); return { ok: true, value }; } catch (error) { return { ok: false, error }; } });
    const settleAll = () => items.forEach((w, j) => (outs[j].ok ? w.resolve(outs[j].value) : w.reject(outs[j].error)));
    if (!outs.some((o) => o.ok)) return settleAll();
    const w = await written("storage.setIf", [key, value, r.revision]);
    if (w.ok) return settleAll();
    r = w;
  }
  throw new Error("storage.update: " + JSON.stringify(key) + " kept changing elsewhere");
};
const drainWrites = async (key, k) => {
  while (k.queue.length) {
    const batch = k.queue.shift();
    try { await (batch.kind === "update" ? runUpdates(key, batch.items) : runWrite(key, batch.items)); }
    catch (e) { for (const w of batch.items) w.reject(e); }
  }
  writeKeys.delete(key);
};
const queueWrite = (key, kind, item) => new Promise((resolve, reject) => {
  let k = writeKeys.get(key);
  const fresh = !k;
  if (!k) writeKeys.set(key, (k = { queue: [] }));
  const last = k.queue[k.queue.length - 1];
  const w = Object.assign({ resolve, reject }, item);
  if (last && last.kind === kind) last.items.push(w);
  else k.queue.push({ kind, items: [w] });
  if (fresh) void drainWrites(key, k);
});
// A value with subscribers: one subscription at the host, the latest kept for late subscribers.
const held = (start, stop) => {
  const fns = new Set();
  let id = 0, has = false, last;
  return (fn) => {
    fns.add(fn);
    if (has) safe(fn, last);
    if (!id) {
      id = ++seq;
      pushes.set(id, (v) => { last = v; has = true; for (const f of [...fns]) safe(f, v); });
      start(id);
    }
    return () => {
      if (!fns.delete(fn) || fns.size > 0 || !id) return;
      pushes.delete(id);
      stop(id);
      id = 0;
      has = false;
    };
  };
};
const state = (name) => held((id) => fire("sub", [id, name]), (id) => fire("unsub", [id]));
const watched = (m) => held((id) => fire(m, [id]), (id) => fire("unwatch", [id]));
const on = (name, fn) => {
  const id = ++seq;
  pushes.set(id, (d) => safe(fn, d));
  fire("sub", [id, "event", name]);
  return () => { if (pushes.delete(id)) fire("unsub", [id]); };
};
const views = (fn) => {
  onView = fn;
  for (const [port, slot] of waitingViews.splice(0)) safe(fn, port, slot);
  return () => { onView = null; };
};

// A slot sized by its content (settings, sidebar): the height of what the box holds (a scroller
// filling it counts its scrolled content), told the host on each change, never the same twice.
// Drawn over the page (the page overlay, the Dashboard's overlay and perch, the panel's edge): where it
// shows something, told the host, which keeps its frame to that much of the window. WebKit on macOS gives
// the wheel to a frame under the pointer whatever its pointer-events: under the rest of the frame the page
// would never scroll. What paints: media (a canvas, a picture), text, a fill, a border, a shadow; inside an
// svg the svg counts. Over PAINT_MAX_ELEMENTS elements it says the whole window (never cut what it draws,
// and never a measure that costs a frame: it runs every frame while an animation does).
const PAINT_MAX_ELEMENTS = 300;
const MEDIA = new Set(["CANVAS", "IMG", "svg", "SVG", "VIDEO", "PICTURE", "IFRAME", "OBJECT", "EMBED"]);
// Its alpha 0 (rgba(…, 0), rgb(… / 0), transparent): no fill.
const clearColour = (c) => {
  if (!c || c === "transparent") return true;
  const inner = c.slice(c.indexOf("(") + 1, c.lastIndexOf(")"));
  const alpha = inner.includes("/") ? inner.slice(inner.lastIndexOf("/") + 1) : inner.split(",").length === 4 ? inner.split(",")[3] : null;
  return alpha !== null && parseFloat(alpha) === 0;
};
const paints = (el, s) => {
  if (MEDIA.has(el.tagName)) return true;
  if (!clearColour(s.backgroundColor) || s.backgroundImage !== "none" || s.boxShadow !== "none") return true;
  if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) return true;
  if (parseFloat(s.borderTopWidth) + parseFloat(s.borderRightWidth) + parseFloat(s.borderBottomWidth) + parseFloat(s.borderLeftWidth) > 0) return true;
  for (const n of Array.from(el.childNodes)) if (n.nodeType === 3 && n.textContent.trim()) return true;
  for (const p of ["::before", "::after"]) { const c = getComputedStyle(el, p).content; if (c && c !== "none" && c !== "normal") return true; }
  return false;
};
const paintedArea = () => {
  let last = "", queued = false;
  const measure = () => {
    queued = false;
    const all = document.body.getElementsByTagName("*");
    const W = innerWidth, H = innerHeight;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    if (all.length > PAINT_MAX_ELEMENTS) { l = 0; t = 0; r = W; b = H; }
    else for (const el of Array.from(all)) {
      if (el.parentElement && el.parentElement.closest("svg")) continue;
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse" || Number(s.opacity) === 0) continue;
      const k = el.getBoundingClientRect();
      if (k.width <= 0 || k.height <= 0 || !paints(el, s)) continue;
      l = Math.min(l, k.left); t = Math.min(t, k.top); r = Math.max(r, k.right); b = Math.max(b, k.bottom);
    }
    l = Math.max(0, Math.floor(l)); t = Math.max(0, Math.floor(t)); r = Math.min(W, Math.ceil(r)); b = Math.min(H, Math.ceil(b));
    const area = r > l && b > t ? [l, t, r, b] : null;
    const key = String(area);
    if (key !== last) { last = key; send({ t: "paint", r: area }); }
    // Moved by an animation (no mutation says so): again next frame while one runs.
    if (document.getAnimations && document.getAnimations().some((a) => a.playState === "running")) queue(16);
  };
  // A timer, not a frame: a frame clipped down to a pixel may get no animation frames.
  const queue = (ms) => { if (!queued) { queued = true; setTimeout(measure, ms || 0); } };
  if (typeof MutationObserver === "function") new MutationObserver(() => queue()).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  addEventListener("resize", () => queue());
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => queue(), quiet);
  queue();
};
const fitHeight = (box) => {
  let last = -1, queued = false;
  const tell = () => {
    queued = false;
    let h = 0;
    for (const c of Array.from(box.children || [])) h = Math.max(h, (c.offsetTop || 0) + Math.max(c.offsetHeight || 0, c.scrollHeight || 0));
    h = Math.min(100000, Math.ceil(h));
    if (h !== last) { last = h; send({ t: "size", h }); }
  };
  const queue = () => { if (!queued) { queued = true; setTimeout(tell, 0); } };
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(queue);
    const watchAll = () => { ro.observe(box); for (const c of Array.from(box.children || [])) ro.observe(c); };
    watchAll();
    if (typeof MutationObserver === "function") new MutationObserver(() => { watchAll(); queue(); }).observe(box, { childList: true, subtree: true, characterData: true });
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(queue, quiet);
  queue();
};

// The app's look: its tokens (again on every theme change) and its fonts.
const sheet = (id) => {
  let el = document.getElementById(id);
  if (!el) { el = document.createElement("style"); el.id = id; document.head.append(el); }
  return el;
};
const applyLook = (v) => {
  if (!v) return;
  if (typeof v.tokens === "string") sheet("ikl-theme").textContent = v.tokens;
  if (typeof v.fonts === "string") sheet("ikl-fonts").textContent = v.fonts;
};

async function start(init, port) {
  watched("look")(applyLook);
  const has = (c) => init.capabilities.includes(c);
  const host = {
    version: 2,
    moduleId: init.moduleId,
    locale: init.locale,
    timer: state("timer"),
    today: state("today"),
    theme: state("theme"),
    budget: state("budget"),
    totals: () => call("totals"),
    history: { daily: (since) => call("history.daily", since === undefined ? [] : [since]) },
    weather: (at) => call("weather", [{ lat: at.lat, lon: at.lon }]),
    geocode: (q) => call("geocode", [q]),
    on,
    surfaces: { catalog: () => init.catalog },
    openSettings: () => fire("openSettings"),
    files: {
      get: (k) => paced(filePace, "files.get", [k]),
      put: (k, b) => call("files.put", [k, b]).then(quiet),
      delete: (k) => call("files.delete", [k]).then(quiet),
    },
    session: {
      get: (k) => paced(sessionPace, "session.get", [String(k)]),
      set: (k, v) => paced(sessionWritePace, "session.set", [String(k), String(v)]).then(quiet),
      delete: (k) => paced(sessionWritePace, "session.delete", [String(k)]).then(quiet),
    },
    storage: {
      get: (k) => paced(getPace, "storage.get", [k]),
      set: (k, v) => queueWrite(k, "write", { value: v }),
      delete: (k) => queueWrite(k, "write", { del: true }),
      // Run here over a read and a write that holds only if nobody wrote meanwhile.
      update: (k, change) => queueWrite(k, "update", { change }),
    },
  };
  if (has("surfaces.light")) {
    // About one cast a frame (the host's pace), the latest winning: each caller hears how its value, or a later one, went.
    let lightAt = -1000, lightTimer = 0, lightNext = null, lightWaiting = [];
    const castLight = () => {
      lightTimer = 0;
      lightAt = performance.now();
      const args = lightNext, waiting = lightWaiting;
      lightNext = null;
      lightWaiting = [];
      call("surfaces.light", args).then(() => { for (const w of waiting) w.resolve(); }, (e) => { report(e); for (const w of waiting) w.reject(e); });
    };
    host.surfaces.light = (vars, off) => {
      const p = new Promise((resolve, reject) => {
        const v = vars == null ? null : Object.fromEntries(Object.entries(vars).map(([k, x]) => [k, String(x)]));
        lightNext = off == null ? [v] : [v, Array.from(off, String)];
        lightWaiting.push({ resolve, reject });
        if (!lightTimer) lightTimer = setTimeout(castLight, Math.max(0, lightAt + Math.ceil(1000 / LIMITS.light[0]) - performance.now()));
      });
      // A caller that ignores it (the refusal is reported above) leaves no unhandled rejection.
      p.catch(quiet);
      return p;
    };
  }
  if (has("share")) host.share = (file, name) => call("share", [file, String(name)]);
  if (has("download")) host.download = (file, name) => call("download", [file, String(name)]).then(quiet);
  if (has("download.large")) host.downloadLarge = (file, name) => call("download.large", [file, String(name)]).then(quiet);
  if (has("open-image")) host.openImage = (file) => call("openImage", [file]).then(quiet);
  if (has("page.importance") && init.role === "view") host.page = { importance: (points) => call("page.importance", [Array.from(points, (p) => [Number(p[0]), Number(p[1])])]) };
  if (has("page.ledges") && init.role === "view") host.ledges = () => call("page.ledges", []);
  if (has("page.info") && init.role === "view") host.info = () => call("page.info", []);
  if (has("cache")) host.cache = { get: (k) => call("cache.get", [k]), put: (k, b) => call("cache.put", [k, b]).then(quiet), delete: (k) => call("cache.delete", [k]).then(quiet) };
  if (has("sheet")) {
    // The control that opened the sheet: the host hands the focus back to this frame, the frame to it (once).
    let opener = null;
    host.sheet = {
      // { size: "wide" }: a centered dialog (the whole screen on a phone); anything else the side sheet.
      open: (opts) => {
        const at = document.activeElement;
        opener = at && at !== document.body ? at : null;
        fire("sheet.open", opts && opts.size === "wide" ? [{ size: "wide" }] : []);
      },
      close: () => fire("sheet.close"),
    };
    addEventListener("focus", () => {
      const el = opener;
      opener = null;
      if (el && el.isConnected && document.activeElement === document.body) el.focus({ preventScroll: true });
    });
  }
  if (has("geo")) host.geo = { here: () => call("geo.here") };
  if (has("dock")) host.dock = { set: (on) => fire("dock.set", [Boolean(on)]) };
  if (has("backdrop.preblurred")) host.backdrop = { preblurred: (on) => fire("backdrop.preblurred", [Boolean(on)]), blur: watched("backdrop.blur") };
  if (has("pointer") && init.role === "view") host.pointer = watched("pointer");
  if (has("pointer.page") && init.role === "view") host.pagePointer = watched("pointer.page");
  if (has("page.anchors") && init.role === "view") host.anchors = () => call("page.anchors", []);
  // Events, not a value: none held for a late listener.
  if (has("page.events") && init.role === "view") host.pageEvents = (fn) => {
    const id = ++seq;
    pushes.set(id, (e) => safe(fn, e));
    fire("page.events", [id]);
    return () => { if (pushes.delete(id)) fire("unwatch", [id]); };
  };
  if (has("layout")) {
    host.layout = watched("layout");
    // The host's fade over the nav above, while it has more below (the sidebar's foot only).
    if (init.role === "view" && init.slot === "sidebar-footer") host.layout.navFade = (on) => fire("layout.navFade", [Boolean(on)]);
  }
  // The page moved under the frame (scroll, resize, a route, a fold, a sheet): told once it settles.
  host.layoutChanged = (fn) => {
    const id = ++seq;
    pushes.set(id, () => safe(fn));
    fire("layoutChanged", [id]);
    return () => { if (pushes.delete(id)) fire("unwatch", [id]); };
  };
  const fail = (what, e) => send({ t: "failed", reason: (what + ": " + String((e && e.message) || e)).slice(0, 400) });
  let mod;
  try {
    // Pinned by the import map's integrity: other bytes never run.
    mod = (await load()).default;
  } catch (e) {
    return fail("load", e);
  }
  if (!mod || mod.id !== init.moduleId || mod.hostApi !== 2 || typeof mod.mount !== "object" || !mod.mount) return fail("load", "not an inkledger module (v2)");
  try {
    if (init.role === "runtime") {
      if (typeof mod.runtime === "function") {
        const off = mod.runtime(Object.assign(host, { views }));
        if (typeof off === "function") unmount = off;
      }
    } else {
      const mount = mod.mount[init.slot];
      if (typeof mount !== "function") throw new Error("nothing to mount in " + init.slot);
      host.slot = init.slot;
      // A row in the phone's More sheet may close it.
      if (init.slot === "mobile-more") host.more = { close: () => fire("more.close") };
      // A card with nothing to show takes itself off the Desk.
      if (init.slot === "dashboard-widget") host.hidden = (on) => fire("box.hidden", [Boolean(on)]);
      // At the host's pace, the latest shape winning: the host refuses faster, and a refused last shape would stay wrong.
      let hitAt = -1000, hitTimer = 0, hitNext = null, hitOpts = {};
      const sendHit = () => {
        hitTimer = 0;
        hitAt = performance.now();
        const shape = hitNext;
        hitNext = null;
        if (Array.isArray(shape)) return fire("hit.set", [shape, hitOpts]);
        const m = alphaMask(shape);
        fire("hit.set", [m, hitOpts], [m.alpha.buffer]);
      };
      host.hit = {
        set: (shape, fn, opts) => {
          activate = typeof fn === "function" ? fn : null;
          hitFocus = opts && typeof opts.onFocus === "function" ? opts.onFocus : null;
          hitDrag = has("drag") && opts && typeof opts.onDrag === "function" ? opts.onDrag : null;
          hitOpts = {};
          if (hitDrag) hitOpts.drag = true;
          if (opts && typeof opts.label === "string") hitOpts.label = opts.label.slice(0, 120);
          if (opts && opts.focusable === true) hitOpts.focusable = true;
          hitNext = shape;
          if (!hitTimer) hitTimer = setTimeout(sendHit, Math.max(0, hitAt + Math.ceil(1000 / LIMITS.hit[0]) - performance.now()));
        },
      };
      if (has("runtime")) {
        if (port) host.runtime = runtimePort = port;
        else runtimeGone = true;
        host.runtimeGone = (fn) => {
          if (runtimeGone) { safe(fn); return quiet; }
          goneFns.add(fn);
          return () => { goneFns.delete(fn); };
        };
      } else if (port) host.runtime = port;
      // Esc in the sheet's frame never reaches the host's dialog: told here (captured, whatever the module stops).
      if (init.slot === "sheet" && has("sheet")) document.addEventListener("keydown", (e) => { if (e.key === "Escape") fire("sheet.close"); }, true);
      const box = document.createElement("div");
      box.id = "ikl-box";
      // The frame is larger than its slot (room for a shadow): the module's box keeps the slot's size.
      const room = init.room;
      if (room) Object.assign(box.style, { top: room.top + "px", right: room.right + "px", bottom: room.bottom + "px", left: room.left + "px" });
      document.body.append(box);
      const off = mount(box, host);
      if (typeof off === "function") unmount = off;
      if (init.fit) fitHeight(box);
      if (init.over) paintedArea();
    }
    send({ t: "mounted" });
  } catch (e) {
    fail("mount", e);
  }
}

// A cleanup's promise (saves in flight), waited for at most LIMITS.cleanupMs; null when it returned none.
const cleanup = (off) => {
  let r;
  try { r = off(); } catch (e) { report(e); }
  if (!r || typeof r.then !== "function") return null;
  return Promise.race([Promise.resolve(r).catch(report), new Promise((res) => setTimeout(res, LIMITS.cleanupMs))]);
};

// The host's watchdog hears from every frame twice a second, with this frame's
// own long tasks since the last beat: frames share a process, so a late beat
// alone can't say whose loop stalled it.
let busy = 0;
let observed = false;
try {
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "self") busy += e.duration; }).observe({ type: "longtask" });
    observed = true;
  }
} catch { /* not reported here */ }
const beatEvery = setInterval;
// No long tasks reported (WebKit, where frames run on the page's thread and all stall together):
// the frame times its own timer and frame callbacks, so the module that loops is the one blamed.
if (!observed) {
  const timed = (fn) => typeof fn !== "function" ? fn : function (...a) {
    const t0 = performance.now();
    try { return fn.apply(this, a); } finally { const ms = performance.now() - t0; if (ms >= 50) busy += ms; }
  };
  for (const k of ["setTimeout", "setInterval", "requestAnimationFrame"]) {
    const native = globalThis[k];
    if (typeof native === "function") globalThis[k] = (fn, ...a) => native.call(globalThis, timed(fn), ...a);
  }
}
beatEvery(() => { send({ t: "beat", busy: Math.min(60000, Math.round(busy)) }); busy = 0; }, LIMITS.beatMs);

addEventListener("message", (e) => {
  if (e.source !== up) return;
  const d = e.data;
  if (!d || d.v !== V) return;
  if (d.t === "res") {
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    if (d.ok) p.resolve(d.value);
    else p.reject(new Error(d.error));
  } else if (d.t === "push") {
    const f = pushes.get(d.id);
    if (f) f(d.value);
  } else if (d.t === "activate") {
    if (activate) safe(activate, d.how && typeof d.how === "object" ? d.how : undefined);
  } else if (d.t === "hit-focus") {
    if (hitFocus) safe(hitFocus, d.focused === true, d.visible === true);
  } else if (d.t === "drag") {
    const g = d.d;
    const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    if (hitDrag && g && (g.phase === "start" || g.phase === "move" || g.phase === "end"))
      safe(hitDrag, g.phase === "end" ? { phase: "end", x: n(g.x), y: n(g.y), vx: n(g.vx), vy: n(g.vy) } : { phase: g.phase, x: n(g.x), y: n(g.y) });
  } else if (d.t === "runtime-gone") {
    runtimeIsGone();
  } else if (d.t === "unmount") {
    // The view (or the runtime) is going: its cleanup runs now, and the host removes the frame once
    // told (or past its deadline). A cleanup that returns a promise is waited for, up to a second.
    const off = unmount;
    unmount = null;
    const done = off ? cleanup(off) : null;
    if (done) void done.then(() => send({ t: "unmounted" }));
    else send({ t: "unmounted" });
  } else if (d.t === "port") {
    if (!e.ports[0]) return;
    if (onView) safe(onView, e.ports[0], d.slot);
    else waitingViews.push([e.ports[0], d.slot]);
  } else if (d.t === "own" && !started && !own && e.ports[0]) {
    own = e.ports[0];
  } else if (d.t === "init" && !started) {
    started = true;
    void start(d, e.ports[0]);
  }
});
// Its box removed with this frame in it (nothing could park it), or the page going: the view's or
// the runtime's cleanup still runs as the document goes (what it then asks of the host may be lost).
addEventListener("pagehide", (e) => {
  // Kept for a back/forward return: the view stays as it is.
  if (e.persisted) return;
  const off = unmount;
  unmount = null;
  if (!off) return;
  void cleanup(off);
  send({ t: "unmounted" });
});
send({ t: "ready" });
`;

const scriptHash = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/**
 * The bootstrap: the import map pins the entry to its hash (SRI) before anything imports it.
 * `scriptHashes`: its two inline scripts, for the policy.
 */
export function frameDocument(entryUrl: string, integrity: string): { html: string; scriptHashes: string[] } {
  const map = inlineJson({ imports: {}, integrity: { [entryUrl]: integrity } });
  const boot = `const ENTRY = ${inlineJson(entryUrl)};
const load = () => import(ENTRY);
${BOOTSTRAP}`;
  const html = `<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}#ikl-box{position:absolute;inset:0}</style>
<script type="importmap">${map}</script>
<script type="module">${boot}</script>
</head><body></body></html>
`;
  return { html, scriptHashes: [scriptHash(map), scriptHash(boot)] };
}
