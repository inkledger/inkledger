// The static demo's changes: a worklog logged, edited or deleted in the page shows the same on
// every recorded answer that holds it (the day's list, the dashboard, the issue).
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => void memory.set(k, v),
  removeItem: (k: string) => void memory.delete(k),
});

const { answerFor, loadRecording } = await import("./store");
const { demoMutation, DemoRefusal } = await import("./mutations");
const { resetDemoChanges } = await import("./overlay");

// A Wednesday at 16:00, Rome (the tests' zone).
const NOW = new Date(2026, 11, 16, 16, 0);
const DAY_FROM = new Date(2026, 11, 16).toISOString();
const DAY_TO = new Date(2026, 11, 17).toISOString();
const at = (h: number, m = 0) => new Date(2026, 11, 16, h, m);

const recorded = {
  id: 7,
  uuid: "u7",
  userId: 2,
  connectionId: 1,
  itemId: 1,
  issueKey: "APP-214",
  remoteId: "demo-7",
  timeSpentSeconds: 3600,
  started: at(9),
  comment: "Queue persistence",
  sink: { state: "synced", locked: null, remote: null, error: null },
};

const rec = (path: string, input: unknown, output: unknown) => ({ path, input: input === null ? null : superjson.serialize(input), output: superjson.serialize(output) });

function load() {
  loadRecording(
    {
      recordedAt: NOW.getTime(),
      offsetMinutes: 60,
      answers: [
        rec("worklogs.list", { from: DAY_FROM, to: DAY_TO }, [recorded]),
        rec("worklogs.list", { issueKey: "APP-214", connectionId: 1 }, [recorded]),
        rec("issues.get", { key: "APP-214", connectionId: 1 }, { key: "APP-214", connectionId: 1, timeSpentSeconds: 3600 }),
        rec("stats.dashboard", null, {
          todaySeconds: 3600,
          weekSeconds: 7200,
          monthSeconds: 9000,
          perDay: [{ date: "2026-12-16", seconds: 3600 }],
          perProject: [{ projectKey: "APP", projectName: "Mobile App", seconds: 9000 }],
        }),
      ],
    },
    // Recorded in Rome's winter offset, replayed the same day: nothing moves.
    { days: 0, offsetMinutes: 60, around: NOW.getTime() },
  );
}

const sameDay = () => (answerFor("worklogs.list", { from: DAY_FROM, to: DAY_TO })?.output ?? []) as never[];
const dashboard = () => answerFor("stats.dashboard", undefined)?.output as { todaySeconds: number; weekSeconds: number; monthSeconds: number; perDay: { seconds: number }[]; perProject: { seconds: number }[] };
const issueTime = () => (answerFor("issues.get", { key: "APP-214" })?.output as { timeSpentSeconds: number }).timeSpentSeconds;
const dayIds = () => (answerFor("worklogs.list", { from: DAY_FROM, to: DAY_TO })?.output as { id: number }[]).map((w) => w.id);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  memory.clear();
  resetDemoChanges();
  load();
});

describe("demo changes", () => {
  it("a new worklog shows on the day, the issue and the dashboard", () => {
    const made = demoMutation("worklogs.create", { issueKey: "APP-214", seconds: 1800, started: at(11).toISOString(), comment: "Retries" }, sameDay)?.output as { id: number; connectionId: number };
    expect(made.connectionId).toBe(1);
    expect(dayIds()).toEqual([made.id, 7]);
    expect(answerFor("worklogs.list", { issueKey: "APP-214", connectionId: 1 })?.output).toHaveLength(2);
    expect(issueTime()).toBe(5400);
    expect(dashboard()).toMatchObject({ todaySeconds: 5400, weekSeconds: 9000, monthSeconds: 10800, perDay: [{ seconds: 5400 }], perProject: [{ seconds: 10800 }] });
  });

  it("an edit replaces the recorded worklog, a delete takes it out", () => {
    demoMutation("worklogs.update", { id: 7, seconds: 5400, started: at(9).toISOString(), comment: "Longer" }, sameDay);
    expect(dayIds()).toEqual([7]);
    expect(issueTime()).toBe(5400);
    expect(dashboard().todaySeconds).toBe(5400);
    const gone = demoMutation("worklogs.delete", { id: 7 }, sameDay)?.output;
    expect(gone).toMatchObject({ ok: true, seconds: 5400, issueKey: "APP-214" });
    expect(dayIds()).toEqual([]);
    expect(issueTime()).toBe(0);
    expect(dashboard()).toMatchObject({ todaySeconds: 0, weekSeconds: 3600, perDay: [{ seconds: 0 }] });
  });

  it("deletes a worklog named by its issue and tracker id, as the issue page does", () => {
    demoMutation("worklogs.delete", { issueKey: "APP-214", remoteId: "demo-7", connectionId: 1 }, sameDay);
    expect(dayIds()).toEqual([]);
    const made = demoMutation("worklogs.create", { issueKey: "APP-214", seconds: 900, started: at(11).toISOString() }, sameDay)?.output as { remoteId: string };
    demoMutation("worklogs.delete", { issueKey: "APP-214", remoteId: made.remoteId }, sameDay);
    expect(dayIds()).toEqual([]);
    expect(issueTime()).toBe(0);
  });

  it("a timer stopped and logged leaves a worklog and no timer; a start pauses the one running", () => {
    loadRecording(
      {
        recordedAt: NOW.getTime(),
        offsetMinutes: 60,
        answers: [
          rec("worklogs.list", { from: DAY_FROM, to: DAY_TO }, [recorded]),
          rec("issues.get", { key: "APP-214", connectionId: 1 }, { key: "APP-214", connectionId: 1, timeSpentSeconds: 3600 }),
          rec("issues.get", { key: "WEB-512", connectionId: 1 }, { key: "WEB-512", connectionId: 1, timeSpentSeconds: 0 }),
          rec("timers.list", null, [
            { issueKey: "WEB-512", connectionId: 1, state: "running", note: "Invoice table", elapsedSeconds: 1800, pausedAt: null, serverNow: NOW, epoch: 3, runningSince: at(15, 30), trackedFrom: at(15, 30) },
          ]),
        ],
      },
      { days: 0, offsetMinutes: 60, around: NOW.getTime() },
    );
    const listed = () => answerFor("timers.list", undefined)?.output as { issueKey: string; state: string; elapsedSeconds: number }[];
    vi.setSystemTime(at(16, 15));
    const started = demoMutation("timers.start", { issueKey: "APP-214" }, sameDay)?.output as { switchedFromAll: { issueKey: string; seconds: number }[] };
    expect(started.switchedFromAll).toMatchObject([{ issueKey: "WEB-512", seconds: 45 * 60 }]);
    expect(listed().map((t) => [t.issueKey, t.state])).toEqual([["WEB-512", "paused"], ["APP-214", "running"]]);
    const stopped = demoMutation("timers.stop", { issueKey: "WEB-512", connectionId: 1 }, sameDay)?.output as { seconds: number; note: string };
    expect(stopped).toMatchObject({ seconds: 45 * 60, note: "Invoice table" });
    demoMutation("worklogs.create", { issueKey: "WEB-512", connectionId: 1, seconds: 45 * 60, started: at(15, 30).toISOString(), comment: "Invoice table", fromTimer: true }, sameDay);
    expect(listed().map((t) => t.issueKey)).toEqual(["APP-214"]);
    expect((answerFor("issues.get", { key: "WEB-512" })?.output as { timeSpentSeconds: number }).timeSpentSeconds).toBe(45 * 60);
    // Its time is logged once: a second log of it is refused.
    expect(() => demoMutation("worklogs.create", { issueKey: "WEB-512", connectionId: 1, seconds: 60, started: at(10).toISOString(), fromTimer: true }, sameDay)).toThrow(DemoRefusal);
  });

  it("a timer with a hole cut in it: its pieces to log, and nothing left after", () => {
    vi.setSystemTime(at(14));
    demoMutation("timers.start", { issueKey: "APP-214", connectionId: 1 }, sameDay);
    vi.setSystemTime(at(16));
    const hole = [{ from: at(14, 30).toISOString(), to: at(15).toISOString() }];
    expect(() => demoMutation("timers.setCuts", { issueKey: "APP-214", connectionId: 1, epoch: 1, cuts: [{ from: at(14).toISOString(), to: at(16).toISOString() }] }, sameDay)).toThrow(DemoRefusal);
    expect(demoMutation("timers.setCuts", { issueKey: "APP-214", connectionId: 1, epoch: 1, cuts: hole }, sameDay)?.output).toMatchObject({ elapsedSeconds: 90 * 60 });
    const list = answerFor("timers.list", undefined)?.output as { pieces: unknown; elapsedSeconds: number }[] | undefined;
    if (list) expect(list[0].pieces).toEqual([{ start: at(14), seconds: 1800 }, { start: at(15), seconds: 3600 }]);
    expect(demoMutation("timers.stop", { issueKey: "APP-214", connectionId: 1 }, sameDay)?.output).toMatchObject({ seconds: 90 * 60 });
    const parts = [{ started: at(14).toISOString(), seconds: 1800 }, { started: at(15).toISOString(), seconds: 3600 }];
    demoMutation("worklogs.create", { issueKey: "APP-214", connectionId: 1, seconds: 5400, started: parts[0].started, parts, comment: "Pages", fromTimer: true }, sameDay);
    expect(demoMutation("timers.stop", { issueKey: "APP-214", connectionId: 1 }, sameDay)?.output).toMatchObject({ found: false });
  });

  it("refuses a worklog overlapping another, as the server does", () => {
    expect(() => demoMutation("worklogs.create", { issueKey: "APP-214", seconds: 1800, started: at(9, 30).toISOString() }, sameDay)).toThrow(DemoRefusal);
    expect(dayIds()).toEqual([7]);
  });

  it("leaves an answered question's log and other changes to the full app", () => {
    expect(demoMutation("worklogs.create", { issueKey: "APP-214", seconds: 60, started: at(12).toISOString(), decision: { id: "x", revision: 0 } }, sameDay)).toBeUndefined();
    expect(demoMutation("issues.addComment", { key: "APP-214", text: "hi" }, sameDay)).toBeUndefined();
  });

  it("keeps the changes for the tab (a reload), until reset", async () => {
    demoMutation("worklogs.create", { issueKey: "APP-214", seconds: 1800, started: at(11).toISOString() }, sameDay);
    vi.resetModules();
    const overlay = await import("./overlay");
    expect(overlay.hasDemoChanges()).toBe(true);
    expect(overlay.ownVersion(1_000_000)?.started).toEqual(at(11));
    overlay.resetDemoChanges();
    expect(overlay.hasDemoChanges()).toBe(false);
  });
});
