import { TRPCClientError } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_ERRORS } from "@contracts/aiLocal";
import { claimReason, refusedForGood, refusedJob } from "./useLocalClaims";

vi.mock("@/lib/trpc", () => ({ trpc: {} }));

const refused = (code: string) => TRPCClientError.from({ error: { message: code, code: -32600, data: { code, httpStatus: 400 } } });

describe("claimReason: the live events that make the desktop look for a run", () => {
  it("the live connection back (hello) looks again", () => {
    expect(claimReason("hello", {}, null)).toBe("claim");
    expect(claimReason("hello", {}, 7)).toBe("claim");
  });

  it("a run queued for a desktop looks; one queued for the server's worker doesn't", () => {
    expect(claimReason("analysis", { id: 3, status: "queued", payMode: "localClaude" }, null)).toBe("claim");
    expect(claimReason("analysis", { id: 3, status: "queued", payMode: "simulator" }, null)).toBeNull();
    expect(claimReason("analysis", { id: 3, status: "running", payMode: "localClaude" }, null)).toBeNull();
    expect(claimReason("analysis", { id: 3, status: "done", payMode: "localClaude" }, null)).toBeNull();
  });

  it("the run this computer runs, ended elsewhere, is stopped; another run's end isn't", () => {
    for (const status of ["cancelled", "failed", "superseded"]) {
      expect(claimReason("analysis", { id: 7, status, payMode: "localClaude" }, 7)).toBe("stop");
      expect(claimReason("analysis", { id: 8, status, payMode: "localClaude" }, 7)).toBeNull();
      expect(claimReason("analysis", { id: 7, status, payMode: "localClaude" }, null)).toBeNull();
    }
    expect(claimReason("analysis", { id: 7, status: "done", payMode: "localClaude" }, 7)).toBeNull();
  });

  it("other events, and shapes that aren't an analysis, do nothing", () => {
    expect(claimReason("timers", { status: "queued", payMode: "localClaude" }, null)).toBeNull();
    expect(claimReason("analysis", null, 7)).toBeNull();
    expect(claimReason("analysis", "queued", 7)).toBeNull();
  });
});

describe("refusedForGood: an outcome the server will never take is dropped in the app", () => {
  it("gone, out of shape or not the caller's", () => {
    for (const code of ["NOT_FOUND", "BAD_REQUEST", "FORBIDDEN"]) expect(refusedForGood(refused(code))).toBe(true);
  });

  it("anything else is kept to post again on the next event", () => {
    expect(refusedForGood(refused("INTERNAL_SERVER_ERROR"))).toBe(false);
    expect(refusedForGood(refused("UNAUTHORIZED"))).toBe(false);
    expect(refusedForGood(TRPCClientError.from(new TypeError("Failed to fetch")))).toBe(false);
    expect(refusedForGood(new Error("offline"))).toBe(false);
  });
});

describe("refusedJob: a claimed job the app wouldn't start ends at once", () => {
  it("as a failed run of that claim, with nothing read", () => {
    const o = refusedJob({ runId: 9, generation: 3 }, 42);
    expect(o).toEqual({ runId: 9, generation: 3, outcome: "failed", errorCode: "cliFailed", result: null, observed: [], skipped: [], repos: [], usage: null, cliVersion: null, finishedAt: 42 });
    expect(LOCAL_ERRORS).toContain(o.errorCode);
  });
});
