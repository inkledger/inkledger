import type { CodeReply, CodeSources } from "./code";
import type { ReadableSlot } from "./desk";
import type { RichDoc } from "./richtext";

/**
 * The Desk's chat (docs/work/desk.md, batches 4c and 4d): what POST /api/desk/chat takes and
 * the server-sent events it answers with, and how its code is read. Shared by the page and the
 * server. The code is the server's copies of the repositories open to the person
 * (docs/work/reference-code.md): the model asks for a tool, the page asks the server to read it and
 * sends the text on with the next round, where the server asks again whether it may still be shown.
 */
export const DESK_CHAT_PATH = "/api/desk/chat";
/** What the chat can reach for the issues shown: the repositories open to the person, the model's tools. */
export const DESK_CHAT_REACH_PATH = "/api/desk/chat/reach";
/** One reading, an answer that wasn't ready (or its next part), and one nobody waits for any more. */
export const DESK_CODE_PATHS = { read: "/api/desk/code/read", more: "/api/desk/code/more", leave: "/api/desk/code/leave" } as const;
/** The turns sent back: the latest ones (an older question falls out first), each at most this long. */
export const DESK_CHAT_KEPT_TURNS = 12;
export const DESK_CHAT_TURN_CHARS = 12_000;
/** Tool rounds per question; after the last the model gets no tools and must answer. */
export const DESK_CHAT_ROUNDS = 12;
/** What was read, as the model gets it (chars): a longer answer is cut, and says so. */
export const DESK_CODE_CHARS = 12_000;
/** What the page found by itself, sent with a question, all together (chars). */
export const DESK_FOUND_CHARS = 16_000;
export const DESK_FOUND_MAX = 40;

/** The reading tools offered to the model (api/code/tools.ts CODE_CALLS; the list of repositories is in its instructions). */
export const DESK_CODE_TOOLS = ["code_glob", "code_grep", "code_read", "code_git"] as const;
export type DeskCodeTool = (typeof DESK_CODE_TOOLS)[number];

/** A repository a text was read from, by its identity and the rules it was read with: both must still hold when the text goes to the model. */
export type DeskReadMark = { key: string; rulesId: string };

/** What reading takes: the call, the versions this question keeps and the folders it has seen. */
export type DeskCodeAsk = { tool: DeskCodeTool; args: Record<string, unknown>; pins: Record<string, string>; seen: Record<string, string> };
export type DeskCodeAnswer = { reply: CodeReply; marks: DeskReadMark[] };

/** A tool the model asked for; the page has it read. */
export type DeskChatToolCall = { name: DeskCodeTool; arguments: Record<string, unknown> };

/** A message as sent: the plain turns, and the current question's tool rounds. */
export type DeskChatWire =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: DeskChatToolCall[] }
  | { role: "tool"; name: DeskCodeTool; content: string; marks: DeskReadMark[] };

/** What the page searched for by itself, before the model: a heading, the text, and what it was read from. */
export type DeskFound = { label: string; text: string; marks: DeskReadMark[] };

/**
 * Pages opened before 0.3.7 send `tools`, `repos`, `extracts` and rounds of tools they ran on the
 * user's computer instead of `code`: accepted, and dropped.
 */
export type DeskChatRequest = {
  panes: readonly ReadableSlot[];
  messages: DeskChatWire[];
  /** The page can have the code read (none offered: the model answers from what it has) */
  code?: { tools: DeskCodeTool[]; found?: DeskFound[] };
};

/** An issue the model read. */
export type DeskChatIssue = { connectionId: number; key: string; title: string };

/** A repository the chat may read; `linked`: of a project of the issues shown. */
export type DeskRepo = { key: string; name: string; folder: string; branch: string | null; commit: string | null; linked: boolean };

export type DeskChatReach = {
  /** The model is set up; it can call tools. */
  model: { on: boolean; tools: boolean };
  /** The projects of the issues shown. `repos` stays for pages opened before 0.3.7, which read there where the code is on this computer: always empty. */
  projects: { containerId: number; key: string; name: string; repos: never[] }[];
  issues: { key: string; title: string }[];
  /** The repositories open to the person, the linked ones first, or why none can be read now. */
  code: { reason: CodeSources["reason"]; message: string | null; repositories: DeskRepo[] };
};

export type DeskChatEvent =
  | { event: "context"; data: { issues: DeskChatIssue[] } }
  | { event: "delta"; data: { text: string } }
  /** The answer so far drawn as a document (a few times a second while it is written). */
  | { event: "draft"; data: { doc: RichDoc } }
  | { event: "done"; data: { markdown: string; doc: RichDoc } }
  /** The model wants tools run: the page has them read and asks again with their results. */
  | { event: "tool_calls"; data: { calls: DeskChatToolCall[] } }
  | { event: "error"; data: { message: string } }
  | { event: "off"; data: { message: string } };
