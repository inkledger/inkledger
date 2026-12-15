import { describe, expect, it } from "vitest";
import { dueTimerAlerts, notifiesHere, quietAgentTimers } from "./useTimerAlerts";

const timer = (connectionId: number, state: "running" | "paused", elapsedSeconds = 7200) => ({ issueKey: "APP-1", connectionId, state, elapsedSeconds });

describe("forgotten-timer alerts", () => {
  it("alerts once per timer, the same key on two trackers counted apart", () => {
    const alerted = new Set<string>();
    // One paused, one running: the paused one must not reset the running one's alert.
    const list = [timer(1, "running"), timer(2, "paused")];
    expect(dueTimerAlerts(list, alerted, 0, 3600)).toHaveLength(1);
    expect(dueTimerAlerts(list, alerted, 30, 3600)).toHaveLength(0);
  });

  it("both alert when both run", () => {
    const due = dueTimerAlerts([timer(1, "running"), timer(2, "running")], new Set(), 0, 3600);
    expect(due.map(d => d.timer.connectionId)).toEqual([1, 2]);
  });

  it("alerts again after the timer was stopped and restarted", () => {
    const alerted = new Set<string>();
    dueTimerAlerts([timer(1, "running")], alerted, 0, 3600);
    dueTimerAlerts([], alerted, 0, 3600);
    expect(dueTimerAlerts([timer(1, "running")], alerted, 0, 3600)).toHaveLength(1);
  });
});

const agent = (live: boolean, state: "running" | "paused" = "running", issueKey = "APP-9") => ({ issueKey, connectionId: 1, state, elapsedSeconds: 7200, byAgent: { label: "Claude Code · app", live } });

describe("a coding agent's timers", () => {
  it("never a forgotten-timer alert while its session is live; one once it is orphaned", () => {
    const alerted = new Set<string>();
    expect(dueTimerAlerts([agent(true)], alerted, 0, 3600)).toHaveLength(0);
    expect(dueTimerAlerts([agent(false)], alerted, 0, 3600)).toHaveLength(1);
  });

  it("the session gone quiet is said once, on the change from live to orphaned", () => {
    const seen = new Map<string, boolean>();
    expect(quietAgentTimers([agent(true)], seen)).toHaveLength(0);
    expect(quietAgentTimers([agent(false)], seen).map(q => q.timer.issueKey)).toEqual(["APP-9"]);
    // Still orphaned at the next poll: nothing new.
    expect(quietAgentTimers([agent(false)], seen)).toHaveLength(0);
    // Taken back by a resumed session, then quiet again: said again.
    expect(quietAgentTimers([agent(true)], seen)).toHaveLength(0);
    expect(quietAgentTimers([agent(false)], seen)).toHaveLength(1);
  });

  it("first seen already orphaned (the page opened later), paused, or the user's own: no notice", () => {
    expect(quietAgentTimers([agent(false)], new Map())).toHaveLength(0);
    const seen = new Map<string, boolean>();
    quietAgentTimers([agent(true)], seen);
    expect(quietAgentTimers([agent(false, "paused")], seen)).toHaveLength(0);
    expect(quietAgentTimers([timer(1, "running")], new Map())).toHaveLength(0);
  });

  it("only the main window notifies, never the floating widget", () => {
    expect(notifiesHere("/")).toBe(true);
    expect(notifiesHere("/issues/APP-1")).toBe(true);
    expect(notifiesHere("/widget")).toBe(false);
  });
});
