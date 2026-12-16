import { describe, expect, it } from "vitest";
import { alertQueue, answeredHere, emptyMemory, keepRunning, needsAttention, putOff, quietAlertId, remember, shouldShow, staysMinimized, learnAlerts, type QueueMemory } from "./alertQueue";

const decision = (id: string, kind: string, createdAt: number, state = "open") => ({ id, kind, state, createdAt });
const agentTimer = (issueKey: string, live: boolean, state = "running") => ({ issueKey, connectionId: 1, state, byAgent: { label: "Claude Code · app", live } });
const userTimer = (issueKey: string, state = "running") => ({ issueKey, connectionId: 1, state, byAgent: null });

const ids = (q: { id: string }[]) => q.map(a => a.id);

describe("the widget's alert queue", () => {
  it("takes the open agent writes and timer logs, oldest first, and leaves every other question out", () => {
    const list = [
      decision("c", "timer-log", 300),
      decision("a", "agent-write", 100),
      decision("x", "idle", 50),
      decision("b", "agent-write", 200, "resolving"),
      decision("gone", "agent-write", 10, "resolved"),
    ];
    expect(ids(alertQueue(list, [], emptyMemory))).toEqual(["a", "b", "c"]);
  });

  it("orders ties by id, so the front never flickers between two fetches", () => {
    expect(ids(alertQueue([decision("b", "timer-log", 5), decision("a", "timer-log", 5)], [], emptyMemory))).toEqual(["a", "b"]);
  });

  it("makes an alert for a coding agent's quiet timer, in order of when this window saw it quiet", () => {
    const timers = [agentTimer("APP-1", false), agentTimer("APP-2", true), userTimer("APP-3"), agentTimer("APP-4", false, "paused")];
    const memory = remember(emptyMemory, [], timers, 150);
    const q = alertQueue([decision("a", "agent-write", 100), decision("b", "timer-log", 200)], timers, memory);
    expect(ids(q)).toEqual(["a", quietAlertId(timers[0]), "b"]);
    expect(q[1]?.kind).toBe("agent-quiet");
  });

  it("keeps a quiet timer's place across fetches, and forgets it once live again", () => {
    const quiet = [agentTimer("APP-1", false)];
    const first = remember(emptyMemory, [], quiet, 100);
    const again = remember(first, [], quiet, 900);
    expect(again).toBe(first);
    expect(again.quietSince.get(quietAlertId(quiet[0]))).toBe(100);
    const live = remember(again, [], [agentTimer("APP-1", true)], 1000);
    expect(live.quietSince.size).toBe(0);
  });

  it("Later puts an alert behind every other, in the order put off, for this window only", () => {
    const list = [decision("a", "agent-write", 1), decision("b", "agent-write", 2), decision("c", "timer-log", 3)];
    let memory: QueueMemory = putOff(emptyMemory, "a");
    expect(ids(alertQueue(list, [], memory))).toEqual(["b", "c", "a"]);
    memory = putOff(memory, "b");
    expect(ids(alertQueue(list, [], memory))).toEqual(["c", "a", "b"]);
    // Put off again: to the very back.
    memory = putOff(memory, "a");
    expect(ids(alertQueue(list, [], memory))).toEqual(["c", "b", "a"]);
  });

  it("an answer here takes the alert out at once; answered elsewhere, the list drops it", () => {
    const list = [decision("a", "agent-write", 1), decision("b", "agent-write", 2)];
    expect(ids(alertQueue(list, [], answeredHere(emptyMemory, "a")))).toEqual(["b"]);
    // Answered on another page: resolved in the list, the next one comes to the front.
    expect(ids(alertQueue([decision("a", "agent-write", 1, "resolved"), list[1]], [], emptyMemory))).toEqual(["b"]);
  });

  it("Keep running silences a quiet timer until its session is live and goes quiet again", () => {
    const quiet = [agentTimer("APP-1", false)];
    const id = quietAlertId(quiet[0]);
    let memory = keepRunning(remember(emptyMemory, [], quiet, 1), id);
    expect(alertQueue([], quiet, memory)).toEqual([]);
    memory = remember(memory, [], quiet, 2);
    expect(alertQueue([], quiet, memory)).toEqual([]);
    // Live again: forgotten; quiet again: asked again.
    memory = remember(memory, [], [agentTimer("APP-1", true)], 3);
    memory = remember(memory, [], quiet, 4);
    expect(ids(alertQueue([], quiet, memory))).toEqual([id]);
  });

  it("forgets what was put off or answered once it is no longer asked", () => {
    const memory = answeredHere(putOff(emptyMemory, "a"), "b");
    const next = remember(memory, [decision("a", "agent-write", 1, "resolved")], [], 5);
    expect(next.deferred).toEqual([]);
    expect(next.answered.size).toBe(0);
  });
});

describe("the widget's window", () => {
  it("asks for attention once per alert that comes to the front, never for one coming back", () => {
    const seen = new Set<string>();
    expect(needsAttention(undefined, seen)).toBe(false);
    expect(needsAttention("a", seen)).toBe(true);
    expect(needsAttention("a", seen)).toBe(false);
    expect(needsAttention("b", seen)).toBe(true);
    // "a" put off came back to the front: not news.
    expect(needsAttention("a", seen)).toBe(false);
  });

  it("is up while an alert waits or a timer runs, hidden otherwise, and decides nothing before the lists are in", () => {
    expect(shouldShow(false, 3, [{ state: "running" }])).toBeNull();
    expect(shouldShow(true, 1, [])).toBe(true);
    expect(shouldShow(true, 0, [{ state: "running" }])).toBe(true);
    expect(shouldShow(true, 0, [{ state: "paused" }])).toBe(false);
    expect(shouldShow(true, 0, [])).toBe(false);
  });

  it("minimised to a pill, comes back whole for any new alert, in front or behind, and stays a pill for those known", () => {
    const known = new Set<string>(["a", "b"]);
    // Known ones in any order (one put off back in front), one answered and gone, none at all: the pill stays.
    expect(staysMinimized(true, ["b", "a"], known)).toBe(true);
    expect(staysMinimized(true, ["a"], known)).toBe(true);
    expect(staysMinimized(true, [], known)).toBe(true);
    // A new one, in front or behind: restored, whatever the user chose.
    expect(staysMinimized(true, ["c", "a"], known)).toBe(false);
    expect(staysMinimized(true, ["a", "b", "c"], known)).toBe(false);
    // Never minimises by itself.
    expect(staysMinimized(false, ["a"], known)).toBe(false);
    expect(staysMinimized(false, ["c"], known)).toBe(false);
  });

  it("learns every alert of the queue once: new ones anywhere ask forward, known ones never again", () => {
    const known = new Set<string>();
    expect(learnAlerts([], known)).toBe(false);
    expect(learnAlerts(["a", "b"], known)).toBe(true);
    expect(learnAlerts(["b", "a"], known)).toBe(false);
    expect(learnAlerts(["a", "b", "c"], known)).toBe(true);
    expect([...known]).toEqual(["a", "b", "c"]);
    expect(learnAlerts(["c"], known)).toBe(false);
  });
});
