import { describe, expect, it } from "vitest";
import { fieldLines, moveEnds, switchStart, versionStateOf } from "./agentWriteAnswer";

describe("fieldLines: every field a write sets, on its card", () => {
  it("names each field as asked, else by id, with its value", () => {
    expect(fieldLines({ fields: { customfield_1: "secret text", resolution: { name: "Done" }, labels: ["a", "b"], points: 3 }, fieldNames: { resolution: "Resolution" } })).toEqual([
      "customfield_1: secret text",
      "Resolution: Done",
      "labels: a, b",
      "points: 3",
    ]);
    expect(fieldLines({})).toEqual([]);
  });
});

describe("moveEnds: a move's card says from which status to which", () => {
  const p = { fromStatus: "To Do", fromCategory: "todo", toStatus: "In Progress", toCategory: "doing" };
  const to = { status: "In Progress", category: "doing" };
  it("starts from where the issue is now, else from where it was when asked", () => {
    expect(moveEnds(p, undefined)).toEqual({ from: { status: "To Do", category: "todo" }, to });
    expect(moveEnds(p, { status: "Waiting", category: "doing" })).toEqual({ from: { status: "Waiting", category: "doing" }, to });
  });
  it("has no start when the request didn't say and nothing is read", () => {
    expect(moveEnds({ toStatus: "Done" }, undefined)).toEqual({ from: null, to: { status: "Done", category: "" } });
  });
});

describe("versionStateOf: what a version's name is in the issue's project, for its card", () => {
  const now = { onIssue: [{ name: "1.0.0" }], project: [{ name: "1.0.0", released: true }, { name: "1.1.0", released: false }, { name: "0.8.0", released: true }], archived: ["0.9.0"] };
  it("reads the name trimmed, in any case", () => {
    expect(versionStateOf(now, " 1.0.0 ")).toBe("set");
    expect(versionStateOf(now, "0.8.0")).toBe("released");
    expect(versionStateOf(now, "1.1.0")).toBe("exists");
    expect(versionStateOf({ ...now, project: [{ name: "Beta", released: false }] }, "beta")).toBe("exists");
    expect(versionStateOf(now, "0.9.0")).toBe("archived");
    expect(versionStateOf(now, "2.0.0")).toBe("new");
  });
  it("is null while the versions are read", () => {
    expect(versionStateOf(undefined, "1.0.0")).toBeNull();
  });
});

describe("switchStart: where a Switch starts, with timers running", () => {
  const at = (h: number, m: number, s = 0) => new Date(2026, 5, 15, h, m, s);
  const now = at(12, 0);
  const runs = (issueKey: string, since: Date, before = 0) => ({ issueKey, state: "running", runningSince: since, trackedFrom: new Date(since.getTime() - before * 1000), pausedAt: null });
  const paused = (issueKey: string, pausedAt: Date) => ({ issueKey, state: "paused", runningSince: null, trackedFrom: pausedAt, pausedAt });
  const one = [runs("PRJ-1", at(9, 0))];
  const start = (timers: Parameters<typeof switchStart>[0], proposed: Date | null, typed: string | null = null) => switchStart(timers, "PRJ-9", proposed, typed, now);

  it("takes the start proposed, to the second, until a clock is typed", () => {
    expect(start(one, at(11, 18, 10))).toEqual({ clock: "11:18", at: at(11, 18, 10), problem: null });
    expect(start(one, at(11, 18, 10), "11:20")).toEqual({ clock: "11:20", at: at(11, 20), problem: null });
    expect(start(one, at(11, 18, 10), "")).toEqual({ clock: "", at: null, problem: null });
    expect(start(one, null)).toEqual({ clock: "", at: null, problem: null });
  });
  it("is empty, saying why, when the proposal is before a timer last started or stopped, or leaves one nothing", () => {
    expect(start([...one, runs("PRJ-2", at(11, 0))], at(10, 0))).toEqual({ clock: "", at: null, problem: { why: "before", since: at(11, 0) } });
    expect(start([...one, paused("PRJ-3", at(11, 30))], at(11, 18))).toMatchObject({ clock: "", problem: { why: "before", since: at(11, 30) } });
    expect(start([runs("PRJ-1", at(11, 18))], at(11, 18, 10))).toMatchObject({ clock: "", problem: { why: "empties", key: "PRJ-1" } });
    // One resumed keeps what it counted before: never emptied.
    expect(start([runs("PRJ-1", at(11, 18), 600)], at(11, 18, 10))).toMatchObject({ clock: "11:18", problem: null });
  });
  it("leaves the holes cut in a timer out of what a Switch leaves it", () => {
    const cut = { ...runs("PRJ-1", at(9, 0)), pieces: [{ start: at(11, 0), seconds: 3600 }] };
    expect(start([cut], at(10, 30))).toMatchObject({ clock: "", problem: { why: "empties", key: "PRJ-1" } });
    expect(start([cut], at(11, 18))).toMatchObject({ clock: "11:18", problem: null });
  });
  it("refuses a clock typed too early or not yet come; in the minute a timer started, it is that start", () => {
    expect(start(one, null, "08:59")).toMatchObject({ clock: "08:59", at: null, problem: { why: "before" } });
    expect(start(one, null, "12:01")).toMatchObject({ clock: "12:01", at: null, problem: { why: "future" } });
    expect(start([runs("PRJ-1", at(9, 0, 40), 600)], null, "09:00")).toEqual({ clock: "09:00", at: at(9, 0, 40), problem: null });
    expect(start([runs("PRJ-1", at(9, 0, 40))], null, "09:00")).toMatchObject({ at: null, problem: { why: "empties" } });
  });
});
