import { afterEach, describe, expect, it, vi } from "vitest";
import { KEEPALIVE_LINE, KEEPALIVE_MS, keepAlive } from "./sse";

describe("keepAlive", () => {
  afterEach(() => void vi.useRealTimers());

  it("writes a comment line while the answer is silent, and none once it has ended", () => {
    vi.useFakeTimers();
    const write = vi.fn(() => Promise.reject(new Error("the client went away")));
    const end = keepAlive({ write });
    vi.advanceTimersByTime(KEEPALIVE_MS - 1);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(KEEPALIVE_MS + 1);
    expect(write.mock.calls).toEqual([[KEEPALIVE_LINE], [KEEPALIVE_LINE]]);
    end();
    vi.advanceTimersByTime(KEEPALIVE_MS * 4);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
