// The changes the static demo takes: worklogs logged, edited and deleted, kept in this tab
// (overlay.ts). Each answers as the server's procedure does; anything else is refused by the link.
import { parseDurationToSeconds } from "@contracts/time";
import { addWorklog, changeWorklog, deleteWorklog, ownVersion, type DemoWorklog } from "./overlay";
import { connectionOf, recordedWorklog } from "./store";

/** Why a change was refused: the message the page shows. */
export class DemoRefusal extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function secondsOf(input: Record<string, unknown>): number {
  const seconds = typeof input.seconds === "number" ? input.seconds : typeof input.timeSpent === "string" ? parseDurationToSeconds(input.timeSpent) : null;
  if (!seconds || seconds <= 0) throw new DemoRefusal("Give the time spent, e.g. 1h 30m.");
  return seconds;
}

function startedOf(input: Record<string, unknown>): Date {
  const started = typeof input.started === "string" ? new Date(input.started) : null;
  if (!started || Number.isNaN(started.getTime())) throw new DemoRefusal("Give when the work started.");
  return started;
}

/** A worklog as the visitor sees it now (named by id, or by issue and tracker id): changed here, or as recorded. */
function current(input: Record<string, unknown>): DemoWorklog {
  const ref =
    typeof input.id === "number"
      ? input.id
      : typeof input.issueKey === "string" && typeof input.remoteId === "string"
        ? { issueKey: input.issueKey, remoteId: input.remoteId }
        : null;
  if (ref === null) throw new DemoRefusal("This worklog is gone.");
  const own = ownVersion(ref);
  if (own) return own;
  const recorded = own === null ? undefined : recordedWorklog(typeof ref === "number" ? { id: ref } : ref);
  if (!recorded) throw new DemoRefusal("This worklog is gone.");
  return recorded as unknown as DemoWorklog;
}

/** Overlaps another worklog of the visitor's (the server refuses those too). */
function overlaps(started: Date, seconds: number, rows: DemoWorklog[], except?: number): boolean {
  const start = started.getTime();
  const end = start + seconds * 1000;
  return rows.some((w) => w.id !== except && w.started.getTime() < end && start < w.started.getTime() + w.timeSpentSeconds * 1000);
}

/** The answer to a change, or undefined when the demo doesn't take it. */
export function demoMutation(path: string, input: unknown, sameDay: (started: Date) => DemoWorklog[]): { output: unknown } | undefined {
  if (!isObject(input)) return undefined;
  switch (path) {
    case "worklogs.create": {
      // A timer's time, split around breaks or answering a question: the full app only.
      if (input.fromTimer || input.parts || input.split || input.decision) return undefined;
      const issueKey = String(input.issueKey);
      const seconds = secondsOf(input);
      const started = startedOf(input);
      if (overlaps(started, seconds, sameDay(started))) throw new DemoRefusal("It overlaps another worklog of yours.");
      const connectionId = typeof input.connectionId === "number" ? input.connectionId : (connectionOf(issueKey) ?? null);
      const row = addWorklog({ issueKey, connectionId, timeSpentSeconds: seconds, started, comment: typeof input.comment === "string" ? input.comment : "", syncedAt: new Date() });
      return { output: row };
    }
    case "worklogs.update": {
      const was = current(input);
      const seconds = secondsOf(input);
      const started = startedOf(input);
      if (overlaps(started, seconds, sameDay(started), was.id)) throw new DemoRefusal("It overlaps another worklog of yours.");
      const row = changeWorklog(was, { timeSpentSeconds: seconds, started, comment: typeof input.comment === "string" ? input.comment : was.comment });
      return { output: { ...row, previousSeconds: was.timeSpentSeconds } };
    }
    case "worklogs.delete": {
      const was = current(input);
      deleteWorklog(was);
      return { output: { ok: true, seconds: was.timeSpentSeconds, issueKey: was.issueKey, connectionId: was.connectionId } };
    }
    // Opening an issue marks it seen: nothing to keep in the demo.
    case "issues.markSeen":
      return { output: { ok: true } };
    default:
      return undefined;
  }
}
