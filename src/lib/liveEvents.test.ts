import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** EventSource as a browser has it: CLOSED once it gives up (a 502 or 503 isn't retried). */
class FakeSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static made: FakeSource[] = [];
  readyState = FakeSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSource.made.push(this);
  }
  readonly url: string;
  addEventListener() {}
  close() {
    this.readyState = FakeSource.CLOSED;
  }
}

describe("the live events' stream", () => {
  beforeEach(() => {
    FakeSource.made = [];
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a stream the browser gave up on is opened again, and closing stops it for good", async () => {
    const { liveEvents } = await import("./liveEvents");
    const close = liveEvents.open(() => undefined);
    const first = FakeSource.made[0];
    first.readyState = FakeSource.CLOSED;
    first.onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSource.made).toHaveLength(2);
    FakeSource.made[1].onopen?.();
    expect(liveEvents.get()).toBe("live");
    close();
    FakeSource.made[1].readyState = FakeSource.CLOSED;
    FakeSource.made[1].onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSource.made).toHaveLength(2);
  });
});
