import { describe, expect, it } from "vitest";
import { forgetSessionState } from "@/lib/accountData";
import { CACHE_MAX_BYTES, CACHE_MAX_ENTRIES, createModuleCache, pageCache, type CacheBackend } from "./cache";

function memory() {
  const rows = new Map<string, { moduleId: string; key: string; value: Blob; at: number }>();
  const id = (m: string, k: string) => `${m}\n${k}`;
  const b: CacheBackend = {
    get: async (m, k) => rows.get(id(m, k))?.value ?? null,
    put: async (m, k, value, at) => void rows.set(id(m, k), { moduleId: m, key: k, value, at }),
    delete: async (m, k) => void rows.delete(id(m, k)),
    entries: async m => [...rows.values()].filter(r => r.moduleId === m).map(r => ({ key: r.key, size: r.value.size, at: r.at })),
    clear: async () => void rows.clear(),
  };
  return { b, rows };
}
const mb = (n: number) => new Blob([new Uint8Array(n * 1024 * 1024)]);

describe("a framed module's cache", () => {
  it("each module its own; at most 32 MB, the oldest written going first", async () => {
    const { b } = memory();
    let t = 0;
    const cache = createModuleCache(b, () => ++t);
    await cache.put("a", "one", mb(12));
    await cache.put("a", "two", mb(12));
    await cache.put("b", "one", mb(30));
    await cache.put("a", "three", mb(12));
    expect(await cache.get("a", "one")).toBeNull();
    expect((await cache.get("a", "two"))?.size).toBe(12 * 1024 * 1024);
    expect((await cache.get("b", "one"))?.size).toBe(30 * 1024 * 1024);
    const total = (await b.entries("a")).reduce((n, e) => n + e.size, 0);
    expect(total).toBeLessThanOrEqual(CACHE_MAX_BYTES);
  });

  it("writes at once still keep under the cap; a rewrite counts once", async () => {
    const { b } = memory();
    const cache = createModuleCache(b);
    await Promise.all(Array.from({ length: 6 }, (_, i) => cache.put("a", `k${i}`, mb(8))));
    await cache.put("a", "k5", mb(8));
    const total = (await b.entries("a")).reduce((n, e) => n + e.size, 0);
    expect(total).toBeLessThanOrEqual(CACHE_MAX_BYTES);
    expect(await cache.get("a", "k5")).not.toBeNull();
    await cache.delete("a", "k5");
    expect(await cache.get("a", "k5")).toBeNull();
  });

  it("at most 256 entries a module, the oldest going first", async () => {
    const { b } = memory();
    let t = 0;
    const cache = createModuleCache(b, () => ++t);
    for (let i = 0; i < CACHE_MAX_ENTRIES + 10; i++) await cache.put("a", `k${i}`, new Blob(["x"]));
    expect(await b.entries("a")).toHaveLength(CACHE_MAX_ENTRIES);
    expect(await cache.get("a", "k0")).toBeNull();
    expect(await cache.get("a", `k${CACHE_MAX_ENTRIES + 9}`)).not.toBeNull();
  });

  it("is the account's: its session ending (a sign-out, another account in) empties it", async () => {
    const { b, rows } = memory();
    const cache = pageCache(() => b);
    await cache.put("stitch", "render", new Blob(["the last account's picture"]));
    forgetSessionState();
    // The clear it started is under way: a read waits for it.
    expect(await cache.get("stitch", "render")).toBeNull();
    expect(rows.size).toBe(0);
  });

  it("reads and writes wait for a clear under way", async () => {
    const { b } = memory();
    let release = () => {};
    let clearing = () => {};
    const reached = new Promise<void>(r => (clearing = r));
    const slow: CacheBackend = { ...b, clear: () => new Promise<void>(r => ((release = () => void b.clear().then(r)), clearing())) };
    const cache = createModuleCache(slow);
    await cache.put("m", "k", new Blob(["old"]));
    const cleared = cache.clear();
    const got = cache.get("m", "k");
    // The backend's clear has begun; it ends only when released.
    await reached;
    release();
    await cleared;
    expect(await got).toBeNull();
  });
});
