import type { AnalysisStatus } from "./aiPlanning";
import type { PayMode } from "./ai";
/**
 * What /api/events tells a user's open pages, shared by the server (which
 * publishes) and the pages (which listen): each names what changed, the data
 * comes from the usual queries.
 *   hello      — the stream (re)opened: the server's build and clock, and
 *                whether the page missed more than can be replayed (`resync`)
 *   timers     — a timer changed
 *   schedule   — the work schedule or a day's hours changed
 *   bucket     — a device switched its bucket
 *   notes      — a Markdown note changed
 *   decisions  — a question to the user opened, its draft typed, or answered
 *   chat       — a chat thread the user is in changed (a message, a read, its members…);
 *                "typing" is ephemeral: never replayed, and it carries no stream id
 *   analysis   — an issue's AI planning changed (a run queued, started, ended) on an issue the
 *                user sees or asked for; how it is paid (a desktop claims local runs)
 * Every event but hello may carry `origin`: the page (x-client-id) that caused it.
 */
export type UserEvent =
  | { type: "timers"; epoch: number }
  | { type: "schedule" }
  | { type: "bucket"; deviceId: string }
  | { type: "notes"; id: string; change: "create" | "content" | "move" | "issue" | "delete" | "restore" | "version" }
  | { type: "decisions"; id: string; revision: number; state: string; fields?: string[] }
  | { type: "chat"; threadId: number; change: ChatChange; by: number; messageId?: number }
  | { type: "analysis"; id: number; issueKey: string; status: AnalysisStatus; payMode: PayMode };

/** What changed in a chat thread. */
export type ChatChange = "message" | "edit" | "read" | "members" | "state" | "react" | "prefs" | "typing" | "gone";

export type LiveEventType = UserEvent["type"] | "hello";

/** Every event a page listens to (EventSource needs each name). */
export const LIVE_EVENTS: readonly LiveEventType[] = ["hello", "timers", "schedule", "bucket", "notes", "decisions", "chat", "analysis"];

/** The first event of a stream. `version`: the server's (contracts/version.ts); a page that knew another one asks /api/version again. */
export type Hello = { build: string | null; version: string; serverNow: number; resync: boolean };
