import { describe, expect, it } from "vitest";
import { focusTimer, liveTitleText, runningTimers, stackTimers, userFocusTimer } from "./timerFocus";

const at = (m: number) => new Date(2026, 10, 3, 9, m);
const timer = (key: string, state: "running" | "paused", t: number, agent = false) => ({
  key,
  state,
  runningSince: state === "running" ? at(t) : null,
  pausedAt: state === "paused" ? at(t) : null,
  byAgent: agent ? { label: "Claude Code · app", live: true } : null,
});

describe("timer focus", () => {
  it("the running ones, newest first; the focus is the one started last", () => {
    const timers = [timer("A", "running", 0), timer("P", "paused", 50), timer("B", "running", 30)];
    expect(runningTimers(timers).map(t => t.key)).toEqual(["B", "A"]);
    expect(focusTimer(timers)?.key).toBe("B");
  });

  it("none running: the one stopped last; none at all: nothing", () => {
    expect(focusTimer([timer("P", "paused", 10), timer("Q", "paused", 40)])?.key).toBe("Q");
    expect(focusTimer([])).toBeUndefined();
  });
});

describe("the user's focus beside a coding agent's timers", () => {
  it("Claude's timer started last: the user's own stays the focus (⌥⇧P acts on it)", () => {
    const timers = [timer("MINE", "running", 0), timer("CLAUDE", "running", 30, true)];
    expect(focusTimer(timers)?.key).toBe("CLAUDE");
    expect(userFocusTimer(timers)?.key).toBe("MINE");
  });

  it("the user's paused timer still wins over a running agent timer", () => {
    expect(userFocusTimer([timer("MINE", "paused", 0), timer("CLAUDE", "running", 30, true)])?.key).toBe("MINE");
  });

  it("only agent timers: the focus among them; none: nothing", () => {
    expect(userFocusTimer([timer("C1", "running", 0, true), timer("C2", "running", 20, true)])?.key).toBe("C2");
    expect(userFocusTimer([])).toBeUndefined();
  });

  it("the stack: the user's focus on top, the other running newest first, then the paused, stopped last first", () => {
    const timers = [
      timer("P1", "paused", 5),
      timer("MINE", "running", 0),
      timer("CLAUDE", "running", 30, true),
      timer("P2", "paused", 40),
      timer("OTHER", "running", 10),
    ];
    // OTHER is the user's newest running timer: their focus, on top even with Claude's started after it.
    expect(stackTimers(timers).map(t => t.key)).toEqual(["OTHER", "CLAUDE", "MINE", "P2", "P1"]);
    expect(stackTimers([])).toEqual([]);
  });
});

describe("the window's title", () => {
  const titled = (key: string, state: "running" | "paused", m: number, agent = false) => ({ ...timer(key, state, m, agent), issueKey: key });

  it("one running: its time and key; several: how many, then the user's focus", () => {
    expect(liveTitleText([titled("A", "running", 0)], "0:10:00")).toBe("▶ 0:10:00 A");
    expect(liveTitleText([titled("A", "running", 0), titled("C", "running", 30, true), titled("P", "paused", 40)], "0:10:00")).toBe("▶ 2 timers · 0:10:00 A");
  });

  it("none running: no prefix", () => {
    expect(liveTitleText([titled("P", "paused", 40)], "0:00:00")).toBe("");
  });
});
