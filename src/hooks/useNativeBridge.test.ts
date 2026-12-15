import { describe, expect, it } from "vitest";
import { trayLines } from "./useNativeBridge";

const tm = (issueKey: string, state: "running" | "paused", byAgent: { label: string; live: boolean } | null = null) => ({ issueKey, connectionId: 1, state, elapsedSeconds: 60, byAgent });

describe("the menu bar's lines", () => {
  it("say who runs a coding agent's timer (quiet once orphaned), else the issue's summary, ticking from the fetch", () => {
    const lines = trayLines(
      [tm("MINE", "running"), tm("CLAUDE", "running", { label: "Claude Code · app", live: true }), tm("GONE", "running", { label: "Claude Code · app", live: false }), tm("LATER", "paused")],
      t => (t.issueKey === "MINE" ? "Fix the login" : null),
      30
    );
    expect(lines.map(l => [l.issueKey, l.label, l.elapsedSeconds, l.running])).toEqual([
      ["MINE", "Fix the login", 90, true],
      ["CLAUDE", "Claude Code · app", 90, true],
      ["GONE", "Claude Code · app · session quiet", 90, true],
      ["LATER", null, 60, false],
    ]);
  });
});
