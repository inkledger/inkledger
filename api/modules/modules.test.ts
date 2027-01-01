import { jiraSignIn } from "../testing/signIn";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "inkledger-modules-"));
const KEY = generateKeyPairSync("ed25519");
const FOREIGN = generateKeyPairSync("ed25519");
process.env.DATABASE_URL = ":memory:";
process.env.MODULES_DIR = DIR;
process.env.MODULES_TRUST_EXTRA_KEY = KEY.publicKey.export({ type: "spki", format: "pem" }).toString();

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import { signEnvelope } from "../vendor/seal/envelope.ts";
import { signManifest, sha256hex } from "../vendor/seal/package.ts";
import { LICENSE_CONTEXT, PACKAGE_CONTEXT } from "@contracts/modules";

const SITE = "https://acme.atlassian.net";
const ENTRY = "export default { id: 'hello', hostApi: 1, mount: {} };\n";

type Signer = typeof KEY;

function license(product: string, signer: Signer = KEY, extra: Record<string, unknown> = {}) {
  const payload = { id: `L-${product}`, email_hash: "h", product, issued: 1, v: 1, ...extra };
  return signEnvelope(Buffer.from(JSON.stringify(payload)), LICENSE_CONTEXT, signer.privateKey);
}

function manifestFor(files: Record<string, string>, over: Record<string, unknown> = {}) {
  return {
    id: "hello",
    version: "1.0.0",
    product: "inkledger.hello",
    entry: "index.js",
    hostApi: { min: 1, max: 1 },
    slots: ["sidebar-footer"],
    name: { en: "Hello", it: "Ciao" },
    files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha256hex(Buffer.from(c))])),
    ...over,
  };
}

/** A bundle as `seal pack` writes it. */
function bundle(files: Record<string, string> = { "index.js": ENTRY }, over: Record<string, unknown> = {}, signer: Signer = KEY) {
  const manifest = manifestFor(files, over);
  const signature = signManifest(manifest, PACKAGE_CONTEXT, signer.privateKey);
  return {
    format: "seal-bundle-v1",
    manifest,
    signature,
    files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, Buffer.from(c).toString("base64")])),
  };
}

describe("add-on modules", () => {
  let cookie = "";
  let app: typeof import("../boot").default;
  let caller: ReturnType<typeof import("../router").appRouter.createCaller>;
  let userId: number;

  const upload = (body: unknown, query = "") =>
    app.request(`/api/modules/upload${query}`, { method: "POST", body: JSON.stringify(body), headers: { cookie } });

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      String(input).endsWith("/rest/api/3/myself")
        ? new Response(JSON.stringify({ accountId: "acc-1", displayName: "Mario" }), { headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 500 }),
    );
    const conn = await import("../queries/connection");
    await conn.resetDbForTests();
    const { appRouter } = await import("../router");
    app = (await import("../boot")).default;
    const resHeaders = new Headers();
    await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username: "m@x.it", secret: "t" });
    cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
    const { userFromRequest } = await import("../context");
    const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
    caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId });
    userId = ctx.user!.id;
  });

  beforeEach(async () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR);
    const { saveLicenses } = await import("./registry");
    await saveLicenses([]);
  });

  it("vendored seal matches its SHA256SUMS (edit it in seal, then sync)", () => {
    const dir = path.join(import.meta.dirname, "../vendor/seal");
    const lines = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8").trim().split("\n");
    for (const line of lines) {
      const [hash, file] = line.split(/\s+/);
      expect(createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex"), file).toBe(hash);
    }
  });

  it("installs a signed bundle, which needs a licence to load", async () => {
    const res = await upload(bundle());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "hello", version: "1.0.0" });
    let [m] = (await caller.modules.list()).modules;
    expect(m.status).toEqual({ state: "needs-license" });
    expect(m.entryUrl).toBeNull();

    await (await import("./registry")).addLicense(license("inkledger.hello"));
    const list = await caller.modules.list();
    [m] = list.modules;
    expect(m.status).toEqual({ state: "active" });
    expect(list.extraKey).toBe(true);
    expect(list.licenses).toEqual([expect.objectContaining({ product: "inkledger.hello" })]);
    expect(m.integrity).toBe(`sha256-${createHash("sha256").update(ENTRY).digest("base64")}`);

    const js = await app.request(m.entryUrl ?? "", { headers: { cookie } });
    expect(js.status).toBe(200);
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect(await js.text()).toBe(ENTRY);
    expect((await app.request(m.entryUrl ?? "")).status).toBe(401);
    const stale = (m.entryUrl ?? "").replace(/\/[0-9a-f]{32}\//, `/${"0".repeat(32)}/`);
    expect((await app.request(stale, { headers: { cookie } })).status).toBe(404);
  });

  it("a licence with a wallet still installs", async () => {
    // A field the store may add (the wallet it's tied to: docs/work/ideas/onchain-licences.md R-4.1), still v1.
    const { addLicense } = await import("./registry");
    const r = await addLicense(license("inkledger.hello", KEY, { holder: { chain: "btc", address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" } }));
    expect(r.ok).toBe(true);
  });

  it("refuses licences that are forged, foreign or from the future", async () => {
    const { addLicense } = await import("./registry");
    expect((await addLicense(license("inkledger.hello", FOREIGN))).ok).toBe(false);
    expect((await addLicense("nonsense")).ok).toBe(false);
    expect((await addLicense(license("inkledger.hello", KEY, { v: 2 }))).ok).toBe(false);
    // Another app's context with the same key does not verify here.
    const agbr = signEnvelope(Buffer.from(JSON.stringify({ id: "x", email_hash: "h", product: "inkledger.hello", issued: 1, v: 1 })), "agbr-licenza-v1\n", KEY.privateKey);
    expect((await addLicense(agbr)).ok).toBe(false);
  });

  it("refuses uploads not signed by a trusted key, or not matching their manifest", async () => {
    expect((await upload(bundle({ "index.js": ENTRY }, {}, FOREIGN))).status).toBe(400);
    const tampered = bundle();
    tampered.files["index.js"] = Buffer.from("alert(1)").toString("base64");
    expect(await (await upload(tampered)).json()).toMatchObject({ ok: false, reason: "mismatch" });
    const extra = bundle();
    (extra.files as Record<string, string>)["evil.js"] = Buffer.from("x").toString("base64");
    expect(await (await upload(extra)).json()).toMatchObject({ ok: false, reason: "extra" });
    const escape = bundle({ "index.js": ENTRY, "../x.js": "x" });
    expect(await (await upload(escape)).json()).toMatchObject({ ok: false });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { product: "inkledger.other" }))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { extra: 1 }))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
    expect((await app.request("/api/modules/upload", { method: "POST", body: JSON.stringify(bundle()) })).status).toBe(401);
    expect(fs.readdirSync(DIR)).toEqual([]);
  });

  it("installs only for who manages the store, and nothing until a forced password change is done", async () => {
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    try {
      await getDb().update(users).set({ role: "member", permissions: "[]" }).where(eq(users.id, userId));
      expect((await upload(bundle())).status).toBe(403);
      await getDb().update(users).set({ role: "admin", mustChangePassword: 1 }).where(eq(users.id, userId));
      expect((await upload(bundle())).status).toBe(403);
      expect(fs.readdirSync(DIR)).toEqual([]);
    } finally {
      await getDb().update(users).set({ role: "admin", mustChangePassword: 0 }).where(eq(users.id, userId));
    }
  });

  it("a module file path that doesn't decode is not found, not a server error", async () => {
    expect((await app.request("/api/modules/hello/abc/bad%E0%A4%A.js", { headers: { cookie } })).status).toBe(404);
  });

  it("runs nothing for an account that may not use modules (useModules)", async () => {
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const { userFromRequest } = await import("../context");
    const { appRouter } = await import("../router");
    try {
      await getDb().update(users).set({ role: "member", permissions: "[]" }).where(eq(users.id, userId));
      const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
      const member = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId });
      expect((await member.modules.list()).canUse).toBe(false);
      await expect(member.modules.storageGet({ moduleId: "hello", key: "k" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await app.request("/api/modules/hello/abc/index.js", { headers: { cookie } })).status).toBe(403);
      // The data migration grants it to the accounts from before.
      const { runDataMigrations } = await import("../queries/dataMigrations");
      const { serverSettings } = await import("@db/schema");
      await getDb().delete(serverSettings).where(eq(serverSettings.key, "data-migrations.done"));
      await runDataMigrations(getDb());
      const [after] = await getDb().select({ permissions: users.permissions }).from(users).where(eq(users.id, userId));
      expect(JSON.parse(after.permissions)).toContain("useModules");
    } finally {
      await getDb().update(users).set({ role: "admin", permissions: "[]" }).where(eq(users.id, userId));
    }
  });

  it("a member runs only the modules granted to it, one by one; members from before keep the installed ones", async () => {
    const { getDb } = await import("../queries/connection");
    const { users, serverSettings } = await import("@db/schema");
    const { userFromRequest } = await import("../context");
    const { appRouter } = await import("../router");
    const { runDataMigrations } = await import("../queries/dataMigrations");
    const as = async (permissions: string[], grants: string[]) => {
      await getDb()
        .update(users)
        .set({ role: "member", permissions: JSON.stringify(permissions), moduleGrants: JSON.stringify(grants) })
        .where(eq(users.id, userId));
      const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
      return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId });
    };
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    try {
      // Where its code is served (read as someone it is granted to).
      const entryUrl = (await (await as(["useModules"], ["hello"])).modules.list()).modules.find((m) => m.id === "hello")?.entryUrl;
      expect(entryUrl).toBeTruthy();
      // Allowed to run modules, none granted: nothing runs, nor is listed, its code isn't served.
      const none = await as(["useModules"], []);
      const listed = await none.modules.list();
      expect(listed.granted).toEqual([]);
      expect(listed.modules).toEqual([]);
      await expect(none.modules.storageGet({ moduleId: "hello", key: "k" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await app.request(entryUrl!, { headers: { cookie } })).status).toBe(403);

      // Granted: it runs.
      const one = await as(["useModules"], ["hello"]);
      expect((await one.modules.list()).granted).toEqual(["hello"]);
      await one.modules.storageSet({ moduleId: "hello", key: "k", value: 1 });
      await one.modules.storageDelete({ moduleId: "hello", key: "k" });
      expect((await app.request(entryUrl!, { headers: { cookie } })).status).toBe(200);

      // Granted but without the permission: nothing.
      const off = await as([], ["hello"]);
      expect((await off.modules.list()).granted).toEqual([]);
      await expect(off.modules.storageGet({ moduleId: "hello", key: "k" })).rejects.toMatchObject({ code: "FORBIDDEN" });

      // An account from before grants (useModules, none listed) keeps the modules installed now.
      await as(["useModules"], []);
      await getDb().delete(serverSettings).where(eq(serverSettings.key, "data-migrations.done"));
      await runDataMigrations(getDb());
      const [after] = await getDb().select({ grants: users.moduleGrants }).from(users).where(eq(users.id, userId));
      expect(JSON.parse(after.grants)).toEqual(["hello"]);
    } finally {
      await getDb().update(users).set({ role: "admin", permissions: "[]", moduleGrants: "[]" }).where(eq(users.id, userId));
    }
  });

  it("refuses an upload from another origin (CSRF)", async () => {
    const res = await app.request("/api/modules/upload", {
      method: "POST",
      body: JSON.stringify(bundle()),
      headers: { cookie, origin: "https://evil.example", host: "localhost" },
    });
    expect(res.status).toBe(403);
  });

  it("keeps a newer version unless forced, and replaces atomically", async () => {
    await upload(bundle({ "index.js": ENTRY }, { version: "2.0.0" }));
    expect(await (await upload(bundle())).json()).toMatchObject({ ok: false, reason: "older-version" });
    expect(await (await upload(bundle(), "?force=1")).json()).toMatchObject({ ok: true, version: "1.0.0" });
    expect(fs.readdirSync(DIR)).toEqual(["hello"]);
  });

  it("a file changed on disk after install stops the module", async () => {
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    fs.writeFileSync(path.join(DIR, "hello/index.js"), "alert(1)");
    const [m] = (await caller.modules.list()).modules;
    expect(m.status).toEqual({ state: "invalid", reason: "mismatch" });
    fs.writeFileSync(path.join(DIR, "hello/index.js"), ENTRY);
    fs.symlinkSync("/etc/hosts", path.join(DIR, "hello/link.js"));
    expect((await caller.modules.list()).modules[0].status).toMatchObject({ state: "invalid" });
  });

  it("an unsupported host API version is never installed, and one already there is not loaded", async () => {
    const future = bundle({ "index.js": ENTRY }, { hostApi: { min: 3, max: 4 }, runtime: "frame" });
    expect(await (await upload(future)).json()).toEqual({ ok: false, reason: "incompatible-host" });
    // As an older inkledger left it on disk (the server was downgraded).
    fs.mkdirSync(path.join(DIR, "hello"));
    fs.writeFileSync(path.join(DIR, "hello/manifest.json"), JSON.stringify(future.manifest));
    fs.writeFileSync(path.join(DIR, "hello/manifest.sig"), String(future.signature));
    fs.writeFileSync(path.join(DIR, "hello/index.js"), ENTRY);
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    expect((await caller.modules.list()).modules[0].status).toEqual({ state: "unsupported-host-api" });
  });

  it("an update this inkledger can't run never replaces the working module", async () => {
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    expect(await (await upload(bundle({ "index.js": ENTRY }, { version: "2.0.0", hostApi: { min: 3, max: 3 }, runtime: "frame" }))).json()).toEqual({ ok: false, reason: "incompatible-host" });
    const [m] = (await caller.modules.list()).modules;
    expect(m).toMatchObject({ version: "1.0.0", status: { state: "active" } });
  });

  it("runs in the page only publisher code built for host API v1", async () => {
    const { runtimeAllowed } = await import("./registry");
    const v1 = { min: 1, max: 1 };
    const v2 = { min: 1, max: 2 };
    expect(runtimeAllowed({ runtime: "inpage", hostApi: v1 }, "publisher")).toBe(true);
    expect(runtimeAllowed({ runtime: "inpage", hostApi: v2 }, "publisher")).toBe(false);
    expect(runtimeAllowed({ runtime: "inpage", hostApi: v1 }, "framed")).toBe(false);
    for (const tier of ["publisher", "framed"] as const) {
      expect(runtimeAllowed({ runtime: "frame", hostApi: v1 }, tier)).toBe(false);
      expect(runtimeAllowed({ runtime: "frame", hostApi: v2 }, tier)).toBe(true);
    }
  });

  it("runs host API 1 in the page and 2 in a frame, side by side", async () => {
    expect(await (await upload(bundle())).json()).toMatchObject({ ok: true });
    const v2 = bundle({ "index.js": ENTRY }, { id: "framed", product: "inkledger.framed", name: { en: "framed", it: "framed" }, version: "2.0.0", hostApi: { min: 2, max: 2 }, runtime: "frame" });
    expect(await (await upload(v2)).json()).toMatchObject({ ok: true });
    const { addLicense } = await import("./registry");
    await addLicense(license("inkledger.hello"));
    await addLicense(license("inkledger.framed"));
    const list = (await caller.modules.list()).modules;
    expect(list.find(m => m.id === "hello")).toMatchObject({ status: { state: "active" }, runtime: "inpage" });
    expect(list.find(m => m.id === "framed")).toMatchObject({ status: { state: "active" }, runtime: "frame" });
  });

  it("a manifest without a runtime runs in the page; one for host API 2 must ask for a frame", async () => {
    await upload(bundle());
    expect((await caller.modules.list()).modules[0]).toMatchObject({ runtime: "inpage", capabilities: [], frameUrl: null, token: null });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { hostApi: { min: 1, max: 2 } }))).json()).toEqual({ ok: false, reason: "runtime-not-allowed" });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { hostApi: { min: 1, max: 2 }, runtime: "inpage" }))).json()).toEqual({ ok: false, reason: "runtime-not-allowed" });
    // As left on disk: never served.
    const bad = bundle({ "index.js": ENTRY }, { hostApi: { min: 1, max: 2 } });
    fs.rmSync(path.join(DIR, "hello"), { recursive: true });
    fs.mkdirSync(path.join(DIR, "hello"));
    fs.writeFileSync(path.join(DIR, "hello/manifest.json"), JSON.stringify(bad.manifest));
    fs.writeFileSync(path.join(DIR, "hello/manifest.sig"), String(bad.signature));
    fs.writeFileSync(path.join(DIR, "hello/index.js"), ENTRY);
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    expect((await caller.modules.list()).modules[0]).toMatchObject({ status: { state: "invalid", reason: "runtime-not-allowed" }, entryUrl: null });
  });

  it("capabilities are a closed list, each once", async () => {
    expect(await (await upload(bundle({ "index.js": ENTRY }, { runtime: "frame", capabilities: ["cookies"] }))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { runtime: "frame", capabilities: ["share", "share"] }))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { runtime: "inpage-ish" }))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
  });

  it("keyboard commands: a framed module hearing page events, chords the browser and the app keep refused", async () => {
    const cmd = (keys: string) => ({ id: "kanbunny.showWays", keys, label: { en: "Show where it can go", it: "Mostra dove può andare" } });
    const framed = { hostApi: { min: 1, max: 2 }, runtime: "frame", capabilities: ["page.events"] };
    for (const bad of [
      { ...framed, commands: [cmd("Mod+Shift+W+E")] },
      { ...framed, commands: [cmd("Mod+K+B")] },
      { ...framed, capabilities: [], commands: [cmd("Mod+Shift+K+B")] },
      { runtime: "inpage", commands: [cmd("Mod+Shift+K+B")] },
    ]) expect(await (await upload(bundle({ "index.js": ENTRY }, bad))).json()).toMatchObject({ ok: false, reason: "manifest-invalid" });
    expect(await (await upload(bundle({ "index.js": ENTRY }, { ...framed, commands: [cmd("Mod+Shift+K+B")] }))).json()).toMatchObject({ ok: true });
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    expect((await caller.modules.list()).modules[0]?.commands).toEqual([cmd("Mod+Shift+K+B")]);
  });

  it("a framed module never reaches the page's loader: no entry URL, and the cookie route refuses its code", async () => {
    expect(await (await upload(bundle({ "index.js": ENTRY }, { hostApi: { min: 1, max: 2 }, runtime: "frame", capabilities: ["share"] }))).json()).toMatchObject({ ok: true });
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    const [m] = (await caller.modules.list()).modules;
    expect(m).toMatchObject({ status: { state: "active" }, runtime: "frame", capabilities: ["share"], entryUrl: null, integrity: null });
    expect(m.frameUrl).toMatch(/^\/modules\/frame\/hello\/[0-9a-f]{32}$/);
    const hash = (m.frameUrl ?? "").split("/").pop();
    expect((await app.request(`/api/modules/hello/${hash}/index.js`, { headers: { cookie } })).status).toBe(404);
  });

  describe("framed modules' code, by token", () => {
    const framed = async () => {
      await upload(bundle({ "index.js": ENTRY, "lib/w.js": "export {};\n" }, { hostApi: { min: 1, max: 2 }, runtime: "frame" }));
      await (await import("./registry")).addLicense(license("inkledger.hello"));
      const [m] = (await caller.modules.list()).modules;
      const hash = (m.frameUrl ?? "").split("/").pop() ?? "";
      return { token: m.token ?? "", hash, url: (file: string, token = m.token ?? "", h = hash, id = "hello") => `/modules/run/${token}/${id}/${h}/${file}` };
    };

    it("serves a framed module's files without a cookie, for any origin, never with credentials", async () => {
      const { token, url } = await framed();
      expect(token).toMatch(/^\d+\.\d+\.[\w-]{43}$/);
      const res = await app.request(url("index.js"), { headers: { origin: "null", "sec-fetch-site": "cross-site" } });
      expect(res.status).toBe(200);
      // Every file starts by taking the peer connections from whatever realm runs it.
      const { CODE_PRELUDE } = await import("./frame");
      expect(CODE_PRELUDE).not.toContain("\n");
      expect(await res.text()).toBe(CODE_PRELUDE + ENTRY);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).not.toContain("immutable");
      expect((await app.request(url("lib/w.js"))).status).toBe(200);
    });

    it("a token runs out", async () => {
      const { hash, url } = await framed();
      const { runToken, runTokenUser } = await import("./runToken");
      const { RUN_TOKEN_MS } = await import("@contracts/modules");
      const old = runToken(userId, "hello", hash, Date.now() - RUN_TOKEN_MS - 2000);
      expect((await app.request(url("index.js", old))).status).toBe(404);
      const fresh = runToken(userId, "hello", hash, 0);
      expect(runTokenUser(fresh, "hello", hash, RUN_TOKEN_MS - 1000)).toBe(userId);
      expect(runTokenUser(fresh, "hello", hash, RUN_TOKEN_MS + 1000)).toBeNull();
    });

    it("frames opened close together ask for the same code URL", async () => {
      const { runToken, runTokenUser } = await import("./runToken");
      const { RUN_TOKEN_MS } = await import("@contracts/modules");
      const hash = "0".repeat(32);
      const t0 = 3_000_000 * 600_000;
      const first = runToken(userId, "hello", hash, t0);
      expect(runToken(userId, "hello", hash, t0 + 599_000)).toBe(first);
      expect(runToken(userId, "hello", hash, t0 + 600_000)).not.toBe(first);
      // The last of them still has most of its hour, none has more.
      expect(runTokenUser(first, "hello", hash, t0 + 599_000 + RUN_TOKEN_MS - 600_000)).toBe(userId);
      expect(runTokenUser(first, "hello", hash, t0 + RUN_TOKEN_MS)).toBeNull();
    });

    it("a token is bound to its module, package and signature", async () => {
      const { token, hash, url } = await framed();
      const [u, exp, sig] = token.split(".");
      const flipped = `${u}.${exp}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
      expect((await app.request(url("index.js", flipped))).status).toBe(404);
      expect((await app.request(url("index.js", `${u}.${Number(exp) + 3600}.${sig}`))).status).toBe(404);
      expect((await app.request(url("index.js", token, "0".repeat(32)))).status).toBe(404);
      expect((await app.request(url("index.js", token, hash, "other"))).status).toBe(404);
      expect((await app.request(url("index.js", "garbage"))).status).toBe(404);
      expect((await app.request(url("index.js", token, hash))).status).toBe(200);
    });

    it("a token is the account's own, held to its grants now", async () => {
      const { token, hash, url } = await framed();
      const { runToken } = await import("./runToken");
      const [, exp, sig] = token.split(".");
      // Another account's id over this account's signature.
      expect((await app.request(url("index.js", `${userId + 1}.${exp}.${sig}`))).status).toBe(404);
      // Well signed, for an account that isn't there.
      expect((await app.request(url("index.js", runToken(userId + 999, "hello", hash)))).status).toBe(404);
      const { getDb } = await import("../queries/connection");
      const { users } = await import("@db/schema");
      try {
        await getDb().update(users).set({ role: "member", permissions: JSON.stringify(["useModules"]), moduleGrants: "[]" }).where(eq(users.id, userId));
        expect((await app.request(url("index.js"))).status).toBe(404);
        await getDb().update(users).set({ moduleGrants: JSON.stringify(["hello"]) }).where(eq(users.id, userId));
        expect((await app.request(url("index.js"))).status).toBe(200);
        await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, userId));
        expect((await app.request(url("index.js"))).status).toBe(404);
      } finally {
        await getDb().update(users).set({ role: "admin", permissions: "[]", moduleGrants: "[]", disabledAt: null }).where(eq(users.id, userId));
      }
    });

    it("only declared code files of the package, nothing outside it", async () => {
      const { url } = await framed();
      for (const f of ["manifest.json", "manifest.sig", "..%2Fmanifest.json", "%2e%2e/%2e%2e/package.json", "lib/..%2Findex.js", "nope.js", "bad%E0%A4%A.js"]) {
        expect((await app.request(url(f))).status, f).toBe(404);
      }
    });

    it("the frame document: its own sandboxed policy, the entry pinned to its hash, never cached", async () => {
      const { hash } = await framed();
      const doc = await app.request(`/modules/frame/hello/${hash}`, { headers: { cookie } });
      expect(doc.status).toBe(200);
      expect(doc.headers.get("content-type")).toContain("text/html");
      expect(doc.headers.get("cache-control")).toBe("no-store");
      expect(doc.headers.get("x-content-type-options")).toBe("nosniff");
      const csp = doc.headers.get("content-security-policy") ?? "";
      const html = await doc.text();
      const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
      expect(scripts.length).toBe(2);
      // Each inline script by its hash: no nonce a nested frame could reuse, nor one the module's imports carry to any URL.
      const hashes = scripts.map(([, , text]) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`).join(" ");
      expect(csp).not.toContain("nonce");
      for (const [, attrs] of scripts) expect(attrs).not.toContain("nonce");
      expect(csp).toBe(
        [
          "sandbox allow-scripts",
          "default-src 'none'",
          `script-src ${hashes} http://localhost/modules/run/`,
          "worker-src blob:",
          "img-src blob: data:",
          "media-src blob:",
          "style-src 'unsafe-inline'",
          "font-src data:",
          "connect-src 'none'",
          "form-action 'none'",
          "base-uri 'none'",
          "frame-ancestors 'self'",
        ].join("; "),
      );
      const map = JSON.parse(scripts[0][2]) as { integrity: Record<string, string> };
      expect(scripts[0][1]).toContain('type="importmap"');
      const [[entryUrl, integrity]] = Object.entries(map.integrity);
      expect(entryUrl).toMatch(new RegExp(`^/modules/run/[^/]+/hello/${hash}/index[.]js$`));
      const { CODE_PRELUDE } = await import("./frame");
      expect(integrity).toBe(`sha256-${createHash("sha256").update(CODE_PRELUDE + ENTRY).digest("base64")}`);
      expect(scripts[1][2]).toContain('send({ t: "ready" })');
      // Nothing but the bootstrap's own text: the entry goes in as JSON.
      expect(scripts[1][2]).toContain(`const ENTRY = ${JSON.stringify(entryUrl)};`);
      // The pinned URL is served, cookie-less, with those bytes.
      expect(await (await app.request(entryUrl)).text()).toBe(CODE_PRELUDE + ENTRY);
    });

    it("the frame document: signed-in, granted, active framed package at its hash only", async () => {
      const { hash } = await framed();
      expect((await app.request(`/modules/frame/hello/${hash}`)).status).toBe(401);
      expect((await app.request(`/modules/frame/hello/${"0".repeat(32)}`, { headers: { cookie } })).status).toBe(404);
      expect((await app.request(`/modules/frame/other/${hash}`, { headers: { cookie } })).status).toBe(404);
      const { getDb } = await import("../queries/connection");
      const { users } = await import("@db/schema");
      try {
        await getDb().update(users).set({ role: "member", permissions: JSON.stringify(["useModules"]), moduleGrants: "[]" }).where(eq(users.id, userId));
        expect((await app.request(`/modules/frame/hello/${hash}`, { headers: { cookie } })).status).toBe(403);
      } finally {
        await getDb().update(users).set({ role: "admin", permissions: "[]", moduleGrants: "[]" }).where(eq(users.id, userId));
      }
      // A module running in the page has no frame.
      await upload(bundle());
      const inpage = /\/([0-9a-f]{32})\//.exec((await caller.modules.list()).modules[0].entryUrl ?? "")?.[1] ?? "";
      expect((await app.request(`/modules/frame/hello/${inpage}`, { headers: { cookie } })).status).toBe(404);
    });

    it("a module running in the page is not served by token, nor gets one", async () => {
      await upload(bundle());
      await (await import("./registry")).addLicense(license("inkledger.hello"));
      const [m] = (await caller.modules.list()).modules;
      expect(m.token).toBeNull();
      const hash = /\/([0-9a-f]{32})\//.exec(m.entryUrl ?? "")?.[1] ?? "";
      const { runToken } = await import("./runToken");
      expect((await app.request(`/modules/run/${runToken(userId, "hello", hash)}/hello/${hash}/index.js`)).status).toBe(404);
    });
  });

  it("a licence holds for every version of its product, older or newer than when it was bought", async () => {
    const { addLicense } = await import("./registry");
    await addLicense(license("inkledger.hello", KEY, { issued: Date.parse("2026-01-01") }));
    for (const version of ["1.0.0", "2.3.0", "10.0.1"]) {
      expect(await (await upload(bundle({ "index.js": ENTRY }, { version }), "?force=1")).json()).toMatchObject({ ok: true, version });
      expect((await caller.modules.list()).modules[0]).toMatchObject({ version, status: { state: "active" } });
    }
    expect(await (await upload(bundle(), "?force=1")).json()).toMatchObject({ ok: true, version: "1.0.0" });
    expect((await caller.modules.list()).modules[0].status).toEqual({ state: "active" });
  });

  it("a rebuild keeps its version but not its build id", async () => {
    await upload(bundle());
    const first = (await caller.modules.list()).modules[0].build;
    await upload(bundle({ "index.js": `${ENTRY}// fix\n` }));
    const second = (await caller.modules.list()).modules[0];
    expect(second.version).toBe("1.0.0");
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(second.build).not.toBe(first);
  });

  it("licence issuers only grow: every key that ever signed a sold licence stays trusted", async () => {
    const { LICENSE_ISSUERS, LICENSE_KEYS } = await import("./keys");
    // Fingerprints of the issuer keys shipped so far; a rotation adds, never removes.
    const shipped = {
      publisher: "MCowBQYDK2VwAyEA1etNGb4TL2Eeu60uWvKF9YvAvz3s0dXPL/rAhXx7OQQ=",
      store: "MCowBQYDK2VwAyEAMc/6TUxBGEtXwPo0Bv99lIeWTIRSjAGIjM/5slACI8g=",
      inbox: "MCowBQYDK2VwAyEAZYHt7yKtYAV5zl3nWxmoyR9LWCXFkjVbCA1GoVGCj/E=",
    };
    for (const [name, body] of Object.entries(shipped)) {
      expect(LICENSE_ISSUERS[name as keyof typeof LICENSE_ISSUERS], name).toContain(body);
      expect(LICENSE_KEYS.some((k) => k.includes(body)), name).toBe(true);
    }
  });

  it("storage: per module, only while active, with limits", async () => {
    await expect(caller.modules.storageSet({ moduleId: "hello", key: "k", value: 1 })).rejects.toThrow();
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    await caller.modules.storageSet({ moduleId: "hello", key: "state", value: { stage: "egg" } });
    expect(await caller.modules.storageGet({ moduleId: "hello", key: "state" })).toMatchObject({ value: { stage: "egg" } });
    await expect(caller.modules.storageSet({ moduleId: "hello", key: "big", value: "x".repeat(20_000) })).rejects.toThrow();
    await caller.modules.storageDelete({ moduleId: "hello", key: "state" });
    expect((await caller.modules.storageGet({ moduleId: "hello", key: "state" })).value).toBeNull();
    for (let i = 0; i < 64; i++) await caller.modules.storageSet({ moduleId: "hello", key: `k${i}`, value: i });
    await expect(caller.modules.storageSet({ moduleId: "hello", key: "one-more", value: 1 })).rejects.toThrow();
    await caller.modules.storageSet({ moduleId: "hello", key: "k0", value: "overwrite is fine" });
  });

  it("files: a cache per module, only while active, evicted by last use, by age and on uninstall", async () => {
    const png = (n: number, fill = 1) => Buffer.alloc(n, fill).toString("base64");
    const ref = { moduleId: "hello", contentType: "image/webp" as const };
    await expect(caller.modules.filePut({ ...ref, key: "a", data: png(10) })).rejects.toThrow();
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
    const files = await import("./files");
    const { FILES_MAX_COUNT, FILES_MAX_TOTAL_BYTES, FILES_MAX_IDLE_MS } = await import("@contracts/modules");
    const me = (await import("../queries/connection")).getDb();
    const { moduleFiles, users } = await import("@db/schema");
    const [u] = await me.select({ id: users.id }).from(users).limit(1);

    await caller.modules.filePut({ ...ref, key: "tree|1", data: png(1000, 7) });
    expect(await caller.modules.fileGet({ moduleId: "hello", key: "tree|1" })).toEqual({ contentType: "image/webp", data: png(1000, 7) });
    expect(await caller.modules.fileGet({ moduleId: "hello", key: "missing" })).toBeNull();
    await expect(caller.modules.filePut({ ...ref, key: "big", data: png(600 * 1024) })).rejects.toThrow();
    await expect(caller.modules.filePut({ moduleId: "hello", key: "x", contentType: "text/html" as never, data: png(10) })).rejects.toThrow();

    // Count cap: the least recently used goes; one read keeps a file.
    for (let i = 0; i < FILES_MAX_COUNT; i++) await caller.modules.filePut({ ...ref, key: `f${i}`, data: png(100) });
    await caller.modules.fileGet({ moduleId: "hello", key: "f0" });
    await caller.modules.filePut({ ...ref, key: "newest", data: png(100) });
    const usage = await files.moduleFilesUsage(u.id, "hello");
    expect(usage.count).toBe(FILES_MAX_COUNT);
    expect(await caller.modules.fileGet({ moduleId: "hello", key: "f0" })).not.toBeNull();
    expect(await caller.modules.fileGet({ moduleId: "hello", key: "newest" })).not.toBeNull();

    // Size cap.
    const big = Math.ceil(FILES_MAX_TOTAL_BYTES / (500 * 1024)) + 1;
    for (let i = 0; i < big; i++) await caller.modules.filePut({ ...ref, key: `big${i}`, data: png(500 * 1024) });
    expect((await files.moduleFilesUsage(u.id, "hello")).bytes).toBeLessThanOrEqual(FILES_MAX_TOTAL_BYTES);

    // Idle for a month: gone.
    await me.update(moduleFiles).set({ usedAt: new Date(Date.now() - FILES_MAX_IDLE_MS - 1000) });
    await caller.modules.filePut({ ...ref, key: "fresh", data: png(10) });
    await files.purgeIdleModuleFiles();
    expect((await files.moduleFilesUsage(u.id, "hello")).count).toBe(1);

    // Uninstall: every file of the module goes.
    await caller.modules.uninstall({ id: "hello" });
    expect((await files.moduleFilesUsage(u.id, "hello")).count).toBe(0);
  });

  it("uninstall removes the module", async () => {
    await upload(bundle());
    expect(await caller.modules.uninstall({ id: "hello" })).toEqual({ removed: true });
    expect((await caller.modules.list()).modules).toEqual([]);
  });

  it("no private key is ever committed", async () => {
    const { spawnSync } = await import("node:child_process");
    // Tracked and untracked files, ignored ones aside; exit 1 means no match.
    const marker = ["BEGIN", "PRIVATE KEY"].join(" (OPENSSH )?");
    const r = spawnSync("git", ["grep", "--untracked", "-l", "-E", marker, "--", "."], {
      cwd: path.join(import.meta.dirname, "../.."),
      encoding: "utf8",
    });
    expect(r.status, r.stdout).toBe(1);
  });

  it("the shipped keys are usable Ed25519 keys; a bare base64 one is accepted", async () => {
    const { PACKAGE_KEYS, LICENSE_KEYS, asPem } = await import("./keys");
    const { loadPublicKey } = await import("../vendor/seal/keys.ts");
    expect(PACKAGE_KEYS.length).toBeGreaterThan(0);
    for (const k of [...PACKAGE_KEYS, ...LICENSE_KEYS]) expect(loadPublicKey(asPem(k)).ok).toBe(true);
    const bare = FOREIGN.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(loadPublicKey(asPem(bare)).ok).toBe(true);
  });

  it("an online licence key never signs packages", async () => {
    const { PACKAGE_KEYS, LICENSE_KEYS } = await import("./keys");
    // Only the offline publisher key is in both lists.
    expect(LICENSE_KEYS.filter((k) => PACKAGE_KEYS.includes(k))).toEqual([...PACKAGE_KEYS]);
    expect(LICENSE_KEYS.length).toBeGreaterThan(PACKAGE_KEYS.length);
  });

  const activate = async (fresh = true) => {
    if (fresh) {
      const { getDb } = await import("../queries/connection");
      const { moduleStorage } = await import("@db/schema");
      await getDb().delete(moduleStorage);
    }
    await upload(bundle());
    await (await import("./registry")).addLicense(license("inkledger.hello"));
  };

  it("totals count only what was logged since the module started counting", async () => {
    await activate();
    const { getDb } = await import("../queries/connection");
    const { worklogs } = await import("@db/schema");
    const at = (ms: number) => ({ userId, issueKey: "OPS-1", remoteId: `w${ms}`, timeSpentSeconds: 3600, started: new Date(ms) });
    await getDb().insert(worklogs).values(at(Date.now() - 86_400_000)); // before install
    const first = await caller.modules.totals({ moduleId: "hello" });
    expect(first.lifetimeLoggedSeconds).toBe(0);
    await getDb().insert(worklogs).values(at(first.since + 1000));
    expect(await caller.modules.totals({ moduleId: "hello" })).toEqual({ lifetimeLoggedSeconds: 3600, weekLoggedSeconds: 3600, since: first.since });
  });

  it("closures: each told once, only the user's own, from when the module first asked unless released, ranked by the site's order now", async () => {
    await activate();
    const { getDb, q } = await import("../queries/connection");
    const { moduleStorage } = await import("@db/schema");
    const { forgetPriorityRanks } = await import("../jira/priorities");
    const { releaseClosuresFrom } = await import("./closures");
    await caller.modules.totals({ moduleId: "hello" });
    const since = Date.now() - 10 * 86_400_000;
    await getDb().update(moduleStorage).set({ value: String(since) }).where(eq(moduleStorage.key, "__since"));
    const [{ id: connectionId }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? LIMIT 1", userId);
    const close = async (key: string, priority: string, rank: number, at: number, assignee = "acc-1") => {
      const [{ id }] = await q<{ id: number }>(
        "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, priority, priority_rank, assignee_id, project_key, project_name, url, synced_at) VALUES (?, ?, ?, ?, 's', 'In corso', 'doing', ?, ?, ?, 'CL', 'CL', 'u', 1) ON CONFLICT (user_id, connection_id, jira_id) DO UPDATE SET category = 'doing' RETURNING id",
        userId, connectionId, key, key, priority, rank, assignee,
      );
      await q("UPDATE issues SET category = 'done', status_changed_at = ? WHERE id = ?", at, id);
    };
    const claim = () => caller.modules.claimClosures({ moduleId: "hello" });
    // Synced while the site's order was ranked the old way: Urgente on Normale's step.
    await close("CL-1", "Urgente", 2, since + 2000);
    await close("CL-0", "Critica", 1, since - 1000);
    await close("CL-2", "Normale", 2, since + 1000);
    const before = globalThis.fetch;
    forgetPriorityRanks();
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      String(input).endsWith("/rest/api/3/priority")
        ? new Response(JSON.stringify(["Bloccante", "Critica", "Urgente", "Normale", "Basso", "Minore"].map((name, i) => ({ id: String(i + 1), name }))), { headers: { "content-type": "application/json" } })
        : before(input),
    );
    try {
      // The past is never told on its own (every module, every user, at the upgrade).
      expect(await claim()).toEqual([]);
      await close("CL-3", "Basso", 3, Date.now() + 1000);
      // A teammate's ticket closed in the list: no carrot.
      await close("CL-T", "Critica", 1, Date.now() + 1500, "teammate");
      expect(await claim()).toEqual([{ connectionId, issueKey: "CL-3", priority: "Basso", priorityRank: 3 }]);
      expect(await claim()).toEqual([]);
      // Released on purpose from a day: oldest first, one per claim, never before the module counts.
      const { users } = await import("@db/schema");
      const [me] = await getDb().select().from(users).where(eq(users.id, userId));
      // One counted live before (never a golden one): the most recent plain closure is skipped, the totals stay exact.
      const skipped = [{ connectionId, issueKey: "CL-2", priority: "Normale", priorityRank: 2 }];
      expect(await releaseClosuresFrom(me, "hello", since - 5000, { already: 1 })).toEqual({ deliver: 1, golden: 1, skipped, applied: false });
      // A dry run writes nothing.
      expect(await claim()).toEqual([]);
      expect(await releaseClosuresFrom(me, "hello", since - 5000, { already: 1, apply: true })).toEqual({ deliver: 1, golden: 1, skipped, applied: true });
      expect(await claim()).toEqual([{ connectionId, issueKey: "CL-1", priority: "Urgente", priorityRank: 1 }]);
      expect(await claim()).toEqual([]);
      // Reopened and closed again: a new closure, told again.
      await close("CL-2", "Normale", 2, Date.now() + 2000);
      expect((await claim()).map((c) => c.issueKey)).toEqual(["CL-2"]);
      // Two tabs asking together never share one.
      for (let i = 0; i < 3; i++) await close(`CL-B${i}`, "Basso", 3, Date.now() + 10_000 + i);
      const got = [...(await Promise.all([claim(), claim()])), await claim()].flat().map((x) => x.issueKey);
      expect(got.sort()).toEqual(["CL-B0", "CL-B1", "CL-B2"]);
    } finally {
      vi.stubGlobal("fetch", before);
      forgetPriorityRanks();
    }
  });

  it("a user can switch one module off and on; progress import keeps the switch", async () => {
    await activate();
    expect((await caller.modules.list()).off).toEqual([]);
    await caller.modules.setEnabled({ id: "hello", enabled: false });
    expect((await caller.modules.list()).off).toEqual(["hello"]);
    const file = await caller.modules.exportProgress({ id: "hello" });
    await caller.modules.importProgress({ text: JSON.stringify(file) });
    expect((await caller.modules.list()).off).toEqual(["hello"]);
    await caller.modules.setEnabled({ id: "hello", enabled: true });
    expect((await caller.modules.list()).off).toEqual([]);
  });

  it("totals give this week apart, from Monday when the module counts all history", async () => {
    await activate();
    const { getDb } = await import("../queries/connection");
    const { worklogs, moduleStorage } = await import("@db/schema");
    const { startOfWeek } = await import("@contracts/time");
    await caller.modules.totals({ moduleId: "hello" });
    await getDb().update(moduleStorage).set({ value: "0" }).where(eq(moduleStorage.key, "__since"));
    const monday = startOfWeek(new Date()).getTime();
    const log = (ms: number, id: string) => ({ userId, issueKey: "OPS-2", remoteId: id, timeSpentSeconds: 1800, started: new Date(ms) });
    await getDb().insert(worklogs).values([log(monday - 86_400_000, "last-week"), log(monday + 60_000, "this-week")]);
    const t = await caller.modules.totals({ moduleId: "hello" });
    expect(t.since).toBe(0);
    expect(t.lifetimeLoggedSeconds - t.weekLoggedSeconds).toBeGreaterThanOrEqual(1800);
    expect(t.weekLoggedSeconds).toBeGreaterThanOrEqual(1800);
  });

  it("totals add up in the database: no row per entry comes back, and a second look writes nothing", async () => {
    await activate();
    const { getDb } = await import("../queries/connection");
    const { worklogs, moduleStorage } = await import("@db/schema");
    const { realSecondsTotal } = await import("@contracts/placement");
    const { startOfWeek } = await import("@contracts/time");
    const { PGlite } = await import("@electric-sql/pglite");
    await caller.modules.totals({ moduleId: "hello" });
    await getDb().update(moduleStorage).set({ value: "0" }).where(eq(moduleStorage.key, "__since"));
    // Parallel, touching, contained, across midnight and across the clock change: the same sum as everywhere else.
    const at = (day: number, h: number, m: number, seconds: number, id: string) => ({ userId, issueKey: "OPS-4", remoteId: id, timeSpentSeconds: seconds, started: new Date(2025, 9, day, h, m) });
    const spread = Array.from({ length: 60 }, (_, i) => at(1 + (i % 30), 8 + (i % 7), (i * 13) % 60, 600 + i * 311, `t-${i}`));
    await getDb().insert(worklogs).values([...spread, at(26, 0, 30, 14400, "t-dst"), at(26, 2, 30, 3600, "t-in"), at(27, 23, 30, 7200, "t-late"), at(28, 0, 10, 3600, "t-early"), at(29, 9, 0, 3630, "t-a"), at(29, 10, 0, 1800, "t-b")]);
    const rows = await getDb().select({ start: worklogs.started, seconds: worklogs.timeSpentSeconds }).from(worklogs).where(eq(worklogs.userId, userId));
    const monday = startOfWeek(new Date());
    const spy = vi.spyOn(PGlite.prototype, "query");
    try {
      const t = await caller.modules.totals({ moduleId: "hello" });
      expect(t).toEqual({ lifetimeLoggedSeconds: realSecondsTotal(rows), weekLoggedSeconds: realSecondsTotal(rows.filter((r) => r.start >= monday)), since: 0 });
      const read = await Promise.all(spy.mock.results.map((r) => r.value as Promise<{ rows: unknown[] }>));
      expect(Math.max(...read.map((r) => r.rows.length))).toBeLessThan(20);
      expect(spy.mock.calls.map(([sql]) => sql).filter((sql) => /^\s*(insert|update)/i.test(sql))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("history: hours per local day, from since, never before the module counts", async () => {
    await activate();
    const { getDb } = await import("../queries/connection");
    const { worklogs, moduleStorage } = await import("@db/schema");
    await caller.modules.totals({ moduleId: "hello" });
    const DAY = 86_400_000;
    const noon = (daysAgo: number) => {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      return d.getTime() - daysAgo * DAY;
    };
    const ymd = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const log = (ms: number, id: string, s = 1800) => ({ userId, issueKey: "OPS-3", remoteId: id, timeSpentSeconds: s, started: new Date(ms) });
    // Days no other test of this file logs on (they log today and around Monday).
    await getDb().insert(worklogs).values([log(noon(40), "h-old"), log(noon(10), "h-a"), log(noon(10) + 3600_000, "h-b", 600), log(noon(9), "h-c")]);
    // Counting from 10 days ago: the 40-day-old log is out.
    await getDb().update(moduleStorage).set({ value: String(noon(11)) }).where(eq(moduleStorage.key, "__since"));
    const days = await caller.modules.historyDaily({ moduleId: "hello" });
    expect(days.filter((d) => d.date >= ymd(noon(11)) && d.date <= ymd(noon(9)))).toEqual([
      { date: ymd(noon(10)), seconds: 2400 },
      { date: ymd(noon(9)), seconds: 1800 },
    ]);
    expect(days.some((d) => d.date === ymd(noon(40)))).toBe(false);
    // A later since narrows it; an earlier one can't widen it.
    expect((await caller.modules.historyDaily({ moduleId: "hello", since: noon(9) - 3600_000 })).map((d) => d.date)).not.toContain(ymd(noon(10)));
    expect((await caller.modules.historyDaily({ moduleId: "hello", since: 0 })).map((d) => d.date)).not.toContain(ymd(noon(40)));
  });

  it("storage revisions: a write over a value read before another write is refused with the latest; an import bumps them", async () => {
    await activate();
    const first = await caller.modules.storageGet({ moduleId: "hello", key: "state" });
    expect(first).toEqual({ value: null, revision: 0 });
    expect(await caller.modules.storageSetIf({ moduleId: "hello", key: "state", value: { n: 1 }, ifRevision: 0 })).toEqual({ revision: 1 });
    // Another tab read revision 0 too: its write is refused, with what is there now.
    expect(await caller.modules.storageSetIf({ moduleId: "hello", key: "state", value: { n: 9 }, ifRevision: 0 })).toEqual({ conflict: true, value: { n: 1 }, revision: 1 });
    // A plain write (older hosts) still goes, and moves the revision on.
    await caller.modules.storageSet({ moduleId: "hello", key: "state", value: { n: 2 } });
    expect((await caller.modules.storageGet({ moduleId: "hello", key: "state" })).revision).toBe(2);
    const file = await caller.modules.exportProgress({ id: "hello" });
    expect(JSON.stringify(file)).not.toContain("revision");
    await caller.modules.importProgress({ text: JSON.stringify(file) });
    const after = await caller.modules.storageGet({ moduleId: "hello", key: "state" });
    expect(after.value).toEqual({ n: 2 });
    expect(after.revision).toBeGreaterThan(2);
  });

  it("storage revisions: a key deleted and written again never comes back to a revision already read, an import included", async () => {
    await activate();
    const ref = { moduleId: "hello", key: "state" };
    await caller.modules.storageSet({ ...ref, value: "v1" });
    const read = await caller.modules.storageGet(ref);
    expect(read.revision).toBe(1);
    const empty = await caller.modules.exportProgress({ id: "hello" });
    // Another tab resets it and writes anew.
    await caller.modules.storageDelete(ref);
    const none = await caller.modules.storageGet(ref);
    expect(none.value).toBeNull();
    await caller.modules.storageSet({ ...ref, value: "v2" });
    expect(await caller.modules.storageSetIf({ ...ref, value: "v3", ifRevision: read.revision })).toMatchObject({ conflict: true, value: "v2" });
    // Over what it read with no value there: refused too, it was written since.
    expect(await caller.modules.storageSetIf({ ...ref, value: "v3", ifRevision: none.revision })).toMatchObject({ conflict: true, value: "v2" });
    // Deleted, then brought back by an import: past what was read before the delete.
    const held = await caller.modules.storageGet(ref);
    await caller.modules.storageDelete(ref);
    // A key with no value is written over what was read of it.
    const again = await caller.modules.storageGet(ref);
    expect(await caller.modules.storageSetIf({ ...ref, value: "v4", ifRevision: again.revision })).toEqual({ revision: again.revision + 1 });
    await caller.modules.storageDelete(ref);
    await caller.modules.importProgress({ text: JSON.stringify(empty) });
    expect((await caller.modules.storageGet(ref)).revision).toBeGreaterThan(held.revision + 1);
  });

  it("host keys are reserved and don't count toward the limit", async () => {
    await activate();
    await expect(caller.modules.storageSet({ moduleId: "hello", key: "__since", value: 0 })).rejects.toThrow();
    await caller.modules.totals({ moduleId: "hello" });
    for (let i = 0; i < 64; i++) await caller.modules.storageSet({ moduleId: "hello", key: `k${i}`, value: i });
  });

  it("progress: export, uninstall wipes it, reinstall starts from zero, import brings it back", async () => {
    await activate();
    const { since } = await caller.modules.totals({ moduleId: "hello" });
    // A closure told before the export: counted in the progress it carries.
    const { q } = await import("../queries/connection");
    await caller.modules.claimClosures({ moduleId: "hello" });
    const [{ id: item }] = await q<{ id: number }>(
      "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, assignee_id, project_key, project_name, url, synced_at) SELECT ?, id, 'PG-1', 'PG-1', 's', 'x', 'doing', remote_account_id, 'PG', 'PG', 'u', 1 FROM connections WHERE user_id = ? LIMIT 1 RETURNING id",
      userId, userId,
    );
    await q("UPDATE issues SET category = 'done', status_changed_at = ? WHERE id = ?", Date.now() + 1000, item);
    expect((await caller.modules.claimClosures({ moduleId: "hello" })).map((c) => c.issueKey)).toEqual(["PG-1"]);
    await caller.modules.storageSet({ moduleId: "hello", key: "state", value: { stage: "adult" } });
    const file = await caller.modules.exportProgress({ id: "hello" });
    expect(file).toMatchObject({ format: "inkledger-progress-v1", module: "hello", since, data: { state: { stage: "adult" } } });

    await caller.modules.uninstall({ id: "hello" });
    await activate(false);
    expect((await caller.modules.storageGet({ moduleId: "hello", key: "state" })).value).toBeNull();
    expect((await caller.modules.totals({ moduleId: "hello" })).since).toBeGreaterThanOrEqual(since);

    await expect(caller.modules.importProgress({ text: JSON.stringify({ ...file, data: { state: { stage: "legend" } } }) })).rejects.toThrow();
    await expect(caller.modules.importProgress({ text: "nonsense" })).rejects.toThrow();
    await caller.modules.importProgress({ text: JSON.stringify(file) });
    expect(await caller.modules.storageGet({ moduleId: "hello", key: "state" })).toMatchObject({ value: { stage: "adult" } });
    expect((await caller.modules.totals({ moduleId: "hello" })).since).toBe(since);
    // What it was told before the uninstall stays told, even released again: the imported progress has counted it.
    const { releaseClosuresFrom } = await import("./closures");
    const { users } = await import("@db/schema");
    const [me] = await (await import("../queries/connection")).getDb().select().from(users).where(eq(users.id, userId));
    expect(await releaseClosuresFrom(me, "hello", since, { apply: true })).toMatchObject({ deliver: 0, golden: 0 });
    expect(await caller.modules.claimClosures({ moduleId: "hello" })).toEqual([]);
  });

  it("an upload is recorded once: done, failed or refused; one by nobody signed in isn't", async () => {
    const { q } = await import("../queries/connection");
    const { flushAudit } = await import("../lib/audit");
    const { sessionCookie } = await import("../lib/session");
    fs.rmSync(path.join(DIR, "hello"), { recursive: true, force: true });
    const [{ id: member }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('no-store', 'N', 1) RETURNING id");
    const token = "token-of-no-store-0123456789abcdef";
    await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", createHash("sha256").update(token).digest("hex"), member, Date.now() + 3_600_000);
    let last = 0;
    const events = async () => {
      await flushAudit();
      const rows = await q<{ id: number; outcome: string; actor_user_id: number; before: string | null; after: string | null }>("SELECT id, outcome, actor_user_id, before, after FROM audit_events WHERE action = 'modules.upload' AND id > ? ORDER BY id", last);
      last = rows.at(-1)?.id ?? last;
      return rows.map((r) => ({ outcome: r.outcome, actor: r.actor_user_id, before: JSON.parse(r.before ?? "null") as unknown, after: JSON.parse(r.after ?? "null") as unknown }));
    };
    await events();

    expect((await upload(bundle())).status).toBe(200);
    expect(await events()).toEqual([{ outcome: "ok", actor: userId, before: null, after: { id: "hello", version: "1.0.0", forced: false } }]);
    expect((await upload(bundle({ "index.js": ENTRY }, { version: "2.0.0" }))).status).toBe(200);
    expect(await events()).toEqual([{ outcome: "ok", actor: userId, before: { version: "1.0.0" }, after: { id: "hello", version: "2.0.0", forced: false } }]);
    expect((await upload(bundle())).status).toBe(400);
    expect(await events()).toEqual([{ outcome: "failed", actor: userId, before: null, after: { forced: false, reason: "older-version" } }]);

    const other = sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0];
    const refused = await app.request("/api/modules/upload", { method: "POST", body: JSON.stringify(bundle()), headers: { cookie: other } });
    expect(refused.status).toBe(403);
    expect(await events()).toEqual([{ outcome: "denied", actor: member, before: null, after: null }]);
    expect((await app.request("/api/modules/upload", { method: "POST", body: JSON.stringify(bundle()) })).status).toBe(401);
    expect(await events()).toEqual([]);
  });
});
