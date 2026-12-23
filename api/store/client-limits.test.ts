import { describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";
process.env.STORE_URL = "https://store.example";

describe("the store Worker's answers, bounded", () => {
  it("never follows a redirect (the store's own address only) and refuses an answer too large", async () => {
    const seen: RequestInit[] = [];
    const big = new TextEncoder().encode(`{"items":[${'"x",'.repeat(800_000)}"x"]}`);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < big.length; i += 65_536) c.enqueue(big.slice(i, i + 65_536));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    await (await import("../queries/connection")).resetDbForTests();
    const { fetchCatalog } = await import("./client");
    await expect(fetchCatalog()).rejects.toMatchObject({ code: "rejected", detail: "too large" });
    expect(seen[0]?.redirect).toBe("error");
    vi.unstubAllGlobals();
  });

  it("a page answering 200 without JSON is the store not reached, on every call", async () => {
    const c = await import("./client");
    const { activationsOf } = await import("../modules/activation");
    vi.stubGlobal("fetch", async () => new Response("<html>Sign in to the Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const unreachable = { code: "unreachable" };
    await expect(c.requestLicense({ product: "inkledger.hello", email: "a@example.com", message: "", locale: "en" })).rejects.toMatchObject(unreachable);
    await expect(c.startCheckout({ product: "inkledger.hello", method: "card" })).rejects.toMatchObject(unreachable);
    await expect(c.tokenStatus("t")).rejects.toMatchObject(unreachable);
    await expect(c.claimPaid("code")).rejects.toMatchObject(unreachable);
    await expect(activationsOf("L")).rejects.toMatchObject(unreachable);
    // The catalog's kept copy still answers.
    const { setServerSetting } = await import("../lib/serverSettings");
    await c.forgetCatalog();
    await setServerSetting("store.catalog", { at: 0, raw: { v: 1, items: [] } });
    expect(await c.fetchCatalog(c.CATALOG_TTL_MS + 1)).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("only the store's own 404 says a request is forgotten; another page's is no answer", async () => {
    const { tokenStatus } = await import("./client");
    vi.stubGlobal("fetch", async () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }));
    await expect(tokenStatus("t")).rejects.toMatchObject({ code: "unreachable", status: 404 });
    vi.stubGlobal("fetch", async () => Response.json({ error: "unknown" }, { status: 404 }));
    expect(await tokenStatus("t")).toBeNull();
    vi.unstubAllGlobals();
  });
});
