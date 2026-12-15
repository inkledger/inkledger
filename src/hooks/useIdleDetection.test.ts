import { describe, expect, it } from "vitest";
import { awayTimers } from "./useIdleDetection";

const at = (m: number) => new Date(2026, 11, 15, 9, m);
const timer = (key: string, m: number, extra: { heldElsewhere?: boolean; byAgent?: { live: boolean } | null; state?: string } = {}) => ({
  key,
  state: extra.state ?? "running",
  runningSince: at(m),
  pausedAt: null,
  heldElsewhere: extra.heldElsewhere ?? false,
  byAgent: extra.byAgent ?? null,
});

describe("which timers time away trims", () => {
  it("only this device's own running timers: never a coding agent's, live or orphaned, nor another device's", () => {
    const timers = [
      timer("MINE", 0),
      timer("CLAUDE", 30, { byAgent: { live: true } }),
      timer("ORPHAN", 20, { byAgent: { live: false } }),
      timer("PHONE", 10, { heldElsewhere: true }),
      timer("PAUSED", 40, { state: "paused" }),
      timer("ALSO", 5),
    ];
    expect(awayTimers(timers).map(t => t.key)).toEqual(["ALSO", "MINE"]);
  });

  it("only agent timers running: nothing to ask about", () => {
    expect(awayTimers([timer("CLAUDE", 0, { byAgent: { live: true } })])).toEqual([]);
  });
});
