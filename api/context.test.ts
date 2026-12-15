import { describe, expect, it } from "vitest";
import { createContext } from "./context";

const ctx = (device: string) =>
  createContext({ req: new Request("http://localhost/api/trpc/timers.list", { headers: { "x-device-id": device } }), resHeaders: new Headers() } as Parameters<typeof createContext>[0]);

describe("the device a page names", () => {
  it("is kept when well formed", async () => {
    expect((await ctx("laptop-0001")).deviceId).toBe("laptop-0001");
  });
  it("is never a coding agent's session: a page can't pose as one to hold or take its timer", async () => {
    expect((await ctx("agent-1-abcdef123456")).deviceId).toBeUndefined();
  });
});
