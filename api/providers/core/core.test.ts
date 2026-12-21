import { describe, expect, it } from "vitest";
import { instant } from "@contracts/values";
import { fakeTrackerCapabilities } from "../fake/adapter";
import { executable, assertTransitionFields } from "./fields";
import { checkActiveSources, checkEntryPage, checkFind } from "./results";
import { assertSeconds } from "./time";
import { trackerProbeExceeds } from "./validate";
import { readPass } from "../conformance/suite";
import { normalizeError, ProviderError, rateLimitedRefusal, readRefusal, retryAfterMs } from "./errors";
import { collectPages } from "./paging";
import type { RemoteIssue, Transition, TrackerProbe, PageToken } from "../types";

const caps = fakeTrackerCapabilities();
const issue = (remoteId: string) => ({ remoteId, key: `A-${remoteId}` }) as RemoteIssue;
const kindOf = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof ProviderError ? e.kind : String(e);
  }
};

describe("durations and amounts", () => {
  it("counters move by positive whole seconds; day totals may be zero", () => {
    expect(kindOf(() => assertSeconds(-60))).toBe("invalid");
    expect(kindOf(() => assertSeconds(1.5))).toBe("invalid");
    expect(kindOf(() => assertSeconds(0))).toBe("invalid");
    expect(kindOf(() => assertSeconds(0, true))).toBe("ok");
  });
});

describe("transition fields", () => {
  const to = { id: "done", name: "Done", category: "done" as const, categoryOrigin: { by: "native" as const }, source: { kind: "itemState" as const } };
  const t = (requirements: Transition["requirements"]): Transition => ({ id: "1", name: "Resolve", to, requirements, remoteUrl: null });

  it("a required field of an unknown type: not executable by inkledger", () => {
    expect(executable(t([{ id: "x", name: "X", required: true, type: "unknown", nativeType: "com.custom" }]))).toBe(false);
    expect(executable(t([{ id: "x", name: "X", required: false, type: "unknown", nativeType: "com.custom" }]))).toBe(true);
  });

  it("values must fill what is asked, as asked, and nothing else", () => {
    const resolve = t([{ id: "resolution", name: "Resolution", required: true, type: "choice", options: [{ id: "1", name: "Done" }] }]);
    expect(kindOf(() => assertTransitionFields(resolve, {}))).toBe("invalid");
    expect(kindOf(() => assertTransitionFields(resolve, { resolution: "9" }))).toBe("invalid");
    expect(kindOf(() => assertTransitionFields(resolve, { resolution: "1", extra: "x" }))).toBe("invalid");
    expect(kindOf(() => assertTransitionFields(resolve, { resolution: "1" }))).toBe("ok");
  });
});

describe("results held to the contract", () => {
  it("an ambiguous lookup lists distinct issues", () => {
    expect(kindOf(() => checkFind({ kind: "ambiguous", candidates: [issue("1"), issue("2")] }))).toBe("ok");
    expect(kindOf(() => checkFind({ kind: "ambiguous", candidates: [issue("1"), issue("1")] }))).toBe("incompatible");
  });

  it("removals only from a feed that declares them", () => {
    const e = caps.time.mode === "entries" ? caps.time.entries : null;
    if (!e || e.model !== "entries") throw new Error("fake has entries");
    const page = { last: true as const, items: [], gone: [{ remoteId: "w", reason: "deleted" as const }], checkpoint: null };
    expect(kindOf(() => checkEntryPage(e, page))).toBe("ok");
    expect(kindOf(() => checkEntryPage({ ...e, feed: { kind: "incremental", removals: false } }, page))).toBe("incompatible");
  });

  it("active workflow sources: each once, each of a declared kind", () => {
    const one = { kind: "itemState" as const, transitions: "direct" as const, ref: { kind: "itemState" as const }, name: "W" };
    const probe = (activeSources: TrackerProbe["activeSources"]): TrackerProbe => ({ capabilities: caps, activeSources, verifiedAt: instant(1) });
    expect(kindOf(() => checkActiveSources(probe([one])))).toBe("ok");
    expect(kindOf(() => checkActiveSources(probe([one, one])))).toBe("incompatible");
    expect(kindOf(() => checkActiveSources(probe([{ kind: "column", transitions: "move", ref: { kind: "column", boardRemoteId: "b" }, name: "B" }])))).toBe("incompatible");
  });

  it("a probe may narrow (less, tighter) but never widen", () => {
    const base = { activeSources: [], verifiedAt: instant(1) };
    const entries = caps.time.mode === "entries" ? caps.time.entries : null;
    if (!entries || entries.model !== "entries" || entries.write.mode !== "entry") throw new Error("fake has entries");
    const narrower = {
      ...caps,
      searchText: false,
      time: { mode: "entries" as const, entries: { ...entries, write: { ...entries.write, update: "recreate" as const }, limits: { maxSeconds: 3600 } } },
    };
    expect(trackerProbeExceeds(caps, { ...base, capabilities: narrower })).toEqual([]);
    expect(trackerProbeExceeds(caps, { ...base, capabilities: { ...caps, watch: true } })).toEqual(["watch"]);
    const looser = { ...caps, time: { mode: "entries" as const, entries: { ...entries, limits: { maxSeconds: 48 * 3600 } } } };
    expect(trackerProbeExceeds(caps, { ...base, capabilities: looser })).toEqual(["time.entries.limits.maxSeconds"]);
  });
});

describe("reading a pass", () => {
  it("refuses a page token that comes back (a loop)", async () => {
    const token = "pg1.loop" as PageToken;
    await expect(readPass(async () => ({ last: false, items: [], gone: [], next: token }), null)).rejects.toThrow(/came back twice/);
  });
});

describe("refusals and lists over HTTP", () => {
  it("a refusal in the service's words: its JSON, else its text, else the status", async () => {
    const pick = (b: { error?: unknown }) => (typeof b.error === "string" ? b.error : undefined);
    expect(await readRefusal(new Response('{"error":"bad hours"}', { status: 422 }), "T", pick)).toEqual({ message: "T: bad hours", said: "bad hours" });
    expect((await readRefusal(new Response("{}", { status: 422 }), "T", pick)).message).toBe("T answered 422");
    expect((await readRefusal(new Response("  Retry later \n", { status: 429 }), "T", pick)).message).toBe("T: Retry later");
    expect((await readRefusal(new Response("<h1>Bad  gateway</h1>", { status: 502 }), "T", pick, { plain: true })).message).toBe("T: Bad gateway");
    expect((await readRefusal(new Response("Bad gateway", { status: 502 }), "T", pick, { jsonOnly: true })).message).toBe("T answered 502");
    expect((await readRefusal(new Response(null, { status: 500 }), "T", pick)).said).toBe("");
  });

  it("a rate limit's wait: Retry-After seconds or date, then the reset, then the fallback", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const inAMinute = new Date(Date.now() + 60_000).toUTCString();
    expect(retryAfterMs(h({ "retry-after": "7" }), 1000)).toBe(7000);
    expect(retryAfterMs(h({ "retry-after": "0" }), 1000)).toBe(1000);
    expect(retryAfterMs(h({ "retry-after": inAMinute }), 1000)).toBe(1000);
    expect(retryAfterMs(h({ "retry-after": inAMinute }), 1000, { httpDate: true })).toBeGreaterThan(50_000);
    expect(retryAfterMs(h({ "x-reset": String(Math.floor(Date.now() / 1000) + 30) }), 1000, { reset: "x-reset" })).toBeGreaterThan(25_000);
    expect(retryAfterMs(h({ "x-reset": "30" }), 1000, { reset: "x-reset" })).toBe(0);
    expect(retryAfterMs(h({ "x-reset": "30" }), 1000, { reset: "x-reset", resetMayBeDelta: true })).toBe(30_000);
  });

  it("a 429 is a rate limit, and a 403 whose quota is spent where the service answers so", () => {
    const res = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers });
    const reset = Math.floor(Date.now() / 1000) + 30;
    expect(rateLimitedRefusal(res(429), "T", { reset: "x-reset" })).toMatchObject({ kind: "rateLimit", status: 429, rateLimit: { retryAfterMs: 60_000, remaining: 0, resetAt: undefined } });
    expect(rateLimitedRefusal(res(429, { "x-reset": String(reset) }), "T", { reset: "x-reset" })?.rateLimit?.resetAt).toBe(reset * 1000);
    const spent = { reset: "x-reset", spent403: true };
    expect(rateLimitedRefusal(res(403, { "x-ratelimit-remaining": "0" }), "T", spent)?.kind).toBe("rateLimit");
    expect(rateLimitedRefusal(res(403, { "retry-after": "5" }), "T", spent)?.rateLimit?.retryAfterMs).toBe(5000);
    expect(rateLimitedRefusal(res(403, { "x-ratelimit-remaining": "0" }), "T", { reset: "x-reset" })).toBeNull();
    expect(rateLimitedRefusal(res(403), "T", spent)).toBeNull();
    expect(rateLimitedRefusal(res(500, { "retry-after": "5" }), "T", spent)).toBeNull();
  });

  it("collects pages until one names no next, bounded", async () => {
    const pages = (n: number) => async (at: number) => ({ rows: [at], next: at < n ? at + 1 : null });
    expect(await collectPages(1, pages(3), 10)).toEqual([1, 2, 3]);
    expect(await collectPages(1, pages(30), 2)).toEqual([1, 2]);
    await expect(collectPages(1, pages(30), 2, () => new ProviderError("incompatible", "too long"))).rejects.toThrow("too long");
  });

  it("an answer that is not the JSON asked for (an HTML login page with a 200) is incompatible, never retried as an outage", async () => {
    const parse = await Promise.resolve(new Response("<!doctype html><title>Sign in</title>").json()).catch((e: unknown) => e);
    expect(parse).toBeInstanceOf(SyntaxError);
    const e = normalizeError(parse);
    expect(e.kind).toBe("incompatible");
    expect(e.transient).toBe(false);
    expect(e.cause).toBe(parse);
  });

  it("a next page that comes back is refused, its rows never read twice", async () => {
    let calls = 0;
    const looping = async (at: string | null) => {
      calls++;
      return { rows: [at], next: at === null ? "a" : at === "a" ? "b" : "a" };
    };
    await expect(collectPages<string | null, string | null>(null, looping, 50)).rejects.toMatchObject({ kind: "incompatible" });
    expect(calls).toBe(3);
    // The first page's own cursor coming back is a loop too.
    await expect(collectPages("x", async () => ({ rows: [1], next: "x" }), 50)).rejects.toMatchObject({ kind: "incompatible" });
  });
});
