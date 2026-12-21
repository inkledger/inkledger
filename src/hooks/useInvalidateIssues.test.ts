import { describe, expect, it, vi } from "vitest";
import { invalidateAfterFollow } from "./useInvalidateIssues";

vi.mock("@/lib/trpc", () => ({ trpc: {} }));

/** A stand-in for trpc.useUtils() that records every path it is asked to invalidate. */
function recorder() {
  const calls: string[] = [];
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) => node([...path, String(key)]),
      apply: () => {
        calls.push(path.join("."));
        return Promise.resolve();
      },
    });
  return { calls, utils: node([]) as Parameters<typeof invalidateAfterFollow>[0] };
}

describe("invalidateAfterFollow: the follow flag lives on the issue and the lists, nowhere else", () => {
  it("refreshes issues.get and the lists, never the tracker-backed queries (comments, description, ...)", async () => {
    const { calls, utils } = recorder();
    await invalidateAfterFollow(utils, "APP-1");
    expect([...calls].sort()).toEqual(["issues.all.invalidate", "issues.favorites.invalidate", "issues.get.invalidate", "issues.list.invalidate"]);
  });
});
