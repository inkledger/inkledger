import { afterAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";
process.env.STORE_URL = "https://store.example";

const item = { id: "hello", product: "inkledger.hello", version: "1.0.0", hostApi: { min: 1, max: 1 }, name: { en: "Hello", it: "Ciao" }, tagline: { en: "Says hello", it: "Saluta" }, mode: "request", price: { amount: 2.99, currency: "EUR" }, methods: { card: true, bitcoin: "soon" } };
const catalog = { v: 1, items: [item] };

describe("the catalog copy kept between restarts", () => {
  afterAll(async () => (await import("../queries/connection")).closeDb());
  const seen: { inm: string | null }[] = [];
  let mode: "etag" | "plain" | "down" = "etag";
  const stub = () =>
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      const inm = new Headers(init?.headers).get("if-none-match");
      seen.push({ inm });
      if (mode === "down") return new Response("x", { status: 503 });
      if (mode === "etag" && inm === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      return new Response(JSON.stringify(catalog), { headers: mode === "etag" ? { etag: '"v1"' } : {} });
    });

  it("revalidates an expired copy with its ETag, and a 304 renews it", async () => {
    stub();
    await (await import("../queries/connection")).resetDbForTests();
    const { fetchCatalog, CATALOG_TTL_MS } = await import("./client");
    const { getServerSetting } = await import("../lib/serverSettings");
    const t0 = 1_000_000;
    expect(await fetchCatalog(t0)).toHaveLength(1);
    expect(seen).toEqual([{ inm: null }]);
    expect(await getServerSetting<{ etag?: string } | null>("store.catalog", null)).toMatchObject({ at: t0, etag: '"v1"' });
    await fetchCatalog(t0 + CATALOG_TTL_MS - 1);
    expect(seen).toHaveLength(1);
    expect(await fetchCatalog(t0 + CATALOG_TTL_MS + 1)).toHaveLength(1);
    expect(seen[1]).toEqual({ inm: '"v1"' });
    // renewed: the TTL runs again from the 304
    await fetchCatalog(t0 + CATALOG_TTL_MS + 100);
    expect(seen).toHaveLength(2);
    expect(await getServerSetting<{ at: number } | null>("store.catalog", null)).toMatchObject({ at: t0 + CATALOG_TTL_MS + 1 });
  });

  it("a stored copy answers after a restart, and a corrupt one is refetched", async () => {
    stub();
    seen.length = 0;
    mode = "plain";
    // A restart: no memory copy, over a database that keeps the stored one. Not by reloading the
    // modules: each reload loads another PGlite, and a loaded worker crashed on them (SIGSEGV).
    const restart = async (stored: unknown) => {
      const client = await import("./client");
      await client.forgetCatalog();
      await (await import("../lib/serverSettings")).setServerSetting("store.catalog", stored);
      return client.fetchCatalog;
    };
    let fetchCatalog = await restart({ at: 5_000_000, raw: catalog });
    expect(await fetchCatalog(5_000_100)).toHaveLength(1);
    expect(seen).toHaveLength(0);
    fetchCatalog = await restart("garbage");
    expect(await fetchCatalog(5_000_100)).toHaveLength(1);
    expect(seen).toEqual([{ inm: null }]);
    // no ETag stored: a plain request; Worker down: the stale copy
    mode = "down";
    expect(await fetchCatalog(5_000_100 + 13 * 3_600_000)).toHaveLength(1);
    expect(seen[1]).toEqual({ inm: null });
  });

  it("the store out of reach: one attempt shared by every caller, then the copy at once for a while", async () => {
    const { forgetCatalog, fetchCatalog, CATALOG_TTL_MS } = await import("./client");
    const { setServerSetting } = await import("../lib/serverSettings");
    await forgetCatalog();
    await setServerSetting("store.catalog", { at: 0, raw: catalog });
    let calls = 0;
    let fail = () => {};
    let asked = () => {};
    const first = new Promise<void>((r) => (asked = r));
    const gone = new Promise<never>((_, no) => (fail = () => no(new TypeError("timed out"))));
    vi.stubGlobal("fetch", () => {
      calls++;
      asked();
      return gone;
    });
    const t0 = CATALOG_TTL_MS + 1;
    const waiting = Promise.all(Array.from({ length: 10 }, () => fetchCatalog(t0)));
    await first;
    fail();
    expect((await waiting).map((items) => items.length)).toEqual(Array.from({ length: 10 }, () => 1));
    expect(calls).toBe(1);
    // A picture asked a moment later: no wait of its own.
    expect(await fetchCatalog(t0 + 5000)).toHaveLength(1);
    expect(calls).toBe(1);
    // Later it asks again.
    stub();
    mode = "plain";
    seen.length = 0;
    expect(await fetchCatalog(t0 + 60_000)).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });
});
