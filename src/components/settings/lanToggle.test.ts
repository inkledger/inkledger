import { describe, expect, it, vi } from "vitest";
import type { LanStatus } from "@/lib/native";
import { toggleLan } from "./lanToggle";

const on = { running: true, addresses: ["https://192.168.1.5:47823"], target: "http://localhost:3000", welcome: "http://192.168.1.5:47824", fingerprint: "ab" } as unknown as LanStatus;
const off = { running: false, addresses: [] } as unknown as LanStatus;

describe("toggleLan: the switch shows what runs", () => {
  it("names refused by the server: the listener is stopped and the error told", async () => {
    const stop = vi.fn(async () => off);
    const out = await toggleLan(true, { start: async () => on, stop, addHosts: async () => Promise.reject(new Error("forbidden")), custom: [] });
    expect(stop).toHaveBeenCalledOnce();
    expect(out.status?.running).toBe(false);
    expect(out.error).toBeInstanceOf(Error);
  });

  it("started and accepted: running, with only the new names asked for", async () => {
    const addHosts = vi.fn(async () => undefined);
    const out = await toggleLan(true, { start: async () => on, stop: async () => off, addHosts, custom: ["mac.example"] });
    expect(addHosts).toHaveBeenCalledWith(["192.168.1.5"]);
    expect(out).toMatchObject({ status: { running: true }, started: true });
  });

  it("switched off: what the desktop says after stopping", async () => {
    expect((await toggleLan(false, { start: async () => on, stop: async () => off, addHosts: async () => undefined, custom: [] })).status?.running).toBe(false);
  });
});
