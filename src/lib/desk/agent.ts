import {
  DESK_CHAT_ROUNDS,
  DESK_FOUND_CHARS,
  type DeskChatEvent,
  type DeskChatIssue,
  type DeskChatRequest,
  type DeskChatToolCall,
  type DeskChatWire,
  type DeskCodeTool,
  type DeskFound,
} from "@contracts/deskChat";
import { CODE_ROOT } from "@contracts/code";
import type { ReadableSlot } from "@contracts/desk";
import type { RichDoc } from "@contracts/richtext";
import { randomUUID } from "@/lib/randomId";
import { cutTo, type ReadAt, type Reading } from "./reading";

/**
 * The Desk chat's agent loop (docs/work/desk.md, batch 4d: a Pi-style native harness). One
 * small state machine: ask the server, which asks the model; when the model wants tools,
 * have them read (`runTool`: the server's copies of the repositories open to the person,
 * reading.ts), append the results and ask again; at most DESK_CHAT_ROUNDS rounds, then
 * the model gets no tools and must answer. Old tool results are compacted to one line each
 * when the conversation nears its budget. With a model that can't call tools, the loop
 * searches the code itself first and sends what it found with the question.
 */

/** A message of the loop: a tool result also keeps its one-line summary, for compaction. */
export type AgentWire = DeskChatWire | (Extract<DeskChatWire, { role: "tool" }> & { brief: string });

/** A tool step as the conversation shows it. */
export type AgentStep = {
  id: string;
  call: DeskChatToolCall;
  status: "running" | "done" | "failed";
  /** One line: what was asked. */
  brief: string;
  /** What the model read (empty while running). */
  text: string;
  /** The repositories it was read from, each at its commit. */
  read: ReadAt[];
};

export type AgentEvent =
  | { type: "context"; issues: DeskChatIssue[] }
  | { type: "delta"; text: string }
  | { type: "draft"; doc: RichDoc }
  /** The text written in a tool round goes into the round, not into the answer. */
  | { type: "reset" }
  | { type: "step"; step: AgentStep }
  | { type: "done"; markdown: string; doc: RichDoc }
  /** Empty: the answer didn't come, said in the page's words. */
  | { type: "error"; message: string }
  | { type: "off"; message: string };

export type AgentDeps = {
  post: (body: DeskChatRequest, signal?: AbortSignal) => AsyncIterable<DeskChatEvent>;
  runTool: (call: DeskChatToolCall, signal?: AbortSignal) => Promise<Reading>;
  /** A tool that takes longer is given up on (the model is told). */
  toolTimeoutMs?: number;
  /** Shown while a step runs: its one-line description. */
  describe?: (call: DeskChatToolCall) => string;
};

export type AgentInput = {
  /** The earlier questions and answers (no tool rounds). */
  history: DeskChatWire[];
  question: string;
  panes: readonly ReadableSlot[];
  /** The tools the model may use now. */
  tools: DeskCodeTool[];
  /** The folders of the repositories of these issues' projects: searched first (none: all of them). */
  repos: string[];
  /** The issues shown, for what the loop searches by itself. */
  issues: { key: string; title: string }[];
  /** The model calls tools; the page searches for it (a model without tools); no code in reach. */
  mode: "tools" | "found" | "none";
};

export type AgentEnd = "done" | "stopped" | "error" | "off";

/** Tool results kept whole however long the conversation (the latest). */
export const KEEP_WHOLE = 3;
/** The current question's rounds, in characters, before old results are compacted. */
export const COMPACT_BUDGET = 40_000;
/** A search through a whole history may wait its turn on the server. */
const TOOL_TIMEOUT_MS = 120_000;
/** Words and repositories the loop searches by itself, at most, and the hits it takes of each search. */
const SEARCHED_WORDS = 8;
const SEARCHED_REPOS = 3;
const SEARCHED_HITS = 20;

const size = (m: AgentWire) => m.content.length + (m.role === "assistant" && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

/**
 * Old tool results replaced by their one line ("read src/x.kt lines 1–200 (elided)"),
 * oldest first, until the whole fits `budget`; the last `keepWhole` results stay whole,
 * and so does every result of the latest round (the model hasn't read them yet).
 */
export function compactWire(wire: readonly AgentWire[], budget = COMPACT_BUDGET, keepWhole = KEEP_WHOLE): AgentWire[] {
  let total = wire.reduce((n, m) => n + size(m), 0);
  if (total <= budget) return [...wire];
  const tools = wire.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const lastRound = wire.reduce((at, m, i) => (m.role === "assistant" && m.tool_calls ? i : at), -1);
  const elidable = new Set(tools.slice(0, Math.max(0, tools.length - keepWhole)).filter(i => lastRound < 0 || i < lastRound));
  return wire.map((m, i) => {
    if (total <= budget || !elidable.has(i) || m.role !== "tool" || !("brief" in m)) return m;
    const content = `${m.brief} (elided)`;
    if (content.length >= m.content.length) return m;
    total -= m.content.length - content.length;
    return { ...m, content };
  });
}

/** The wire as the server takes it (summaries stay here). */
const toRequest = (wire: readonly AgentWire[]): DeskChatWire[] => wire.map(m => (m.role === "tool" ? { role: "tool", name: m.name, content: m.content, marks: m.marks } : m));

const STOP_WORDS = new Set(
  "about above after again against because before being below between could doesn should their there these those through under until where which while would with without dalla dalle della delle degli dello nella nelle negli sulla sulle quando quello questa questo sono come anche ancora dopo prima senza tutti tutte"
    .split(" "),
);

/** What the loop looks for by itself: each issue's key, and two distinctive words of its title. */
export function searchedFor(issues: readonly { key: string; title: string }[]): { keys: string[]; words: string[] } {
  const keys = [...new Set(issues.map(i => i.key))].slice(0, SEARCHED_WORDS);
  const words = issues.flatMap(issue => {
    const said = (issue.title.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(w => w.length >= 5 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
    return [...new Set(said)]
      .map((w, i) => ({ w, i }))
      .sort((a, b) => b.w.length - a.w.length || a.i - b.i)
      .slice(0, 2)
      .map(({ w }) => w);
  });
  return { keys, words: [...new Set(words)].slice(0, Math.max(0, SEARCHED_WORDS - keys.length)) };
}

/** The searches the loop makes by itself, repository by repository: the keys, then the words, in the files and in the commits' messages (a fix seldom names the key). */
export function firstSearches(issues: readonly { key: string; title: string }[], repos: readonly string[]): DeskChatToolCall[][] {
  const { keys, words } = searchedFor(issues);
  const plain = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
  // One line for git's own words: a key or a title's word holds no quote.
  const inLog = (list: readonly string[]) => `log -n ${SEARCHED_HITS} -i ${list.map(w => `--grep='${w.replace(/['\\]/g, "")}'`).join(" ")}`;
  const scopes = repos.length ? repos.slice(0, SEARCHED_REPOS) : [null];
  return scopes.map(repo =>
    [keys, words]
      .filter(list => list.length > 0)
      .flatMap((list): DeskChatToolCall[] => [
        { name: "code_grep", arguments: { pattern: list.map(plain).join("|"), "-i": true, output_mode: "content", head_limit: SEARCHED_HITS, ...(repo === null ? {} : { path: `${CODE_ROOT}${repo}/` }) } },
        { name: "code_git", arguments: { command: inLog(list), ...(repo === null ? {} : { repo }) } },
      ]),
  );
}

/** What was found, as it is sent: each search as it came while there is room, the last one cut. */
export function foundWithin(items: readonly DeskFound[], cap = DESK_FOUND_CHARS): DeskFound[] {
  let room = cap;
  return items.flatMap(({ label, text, marks }) => {
    const left = room - label.length;
    // Too little to say anything.
    if (!text.trim() || left < 200) return [];
    const cut = cutTo(text.trim(), left);
    room = left - cut.length;
    return [{ label, text: cut, marks }];
  });
}

class Stopped extends Error {}

/** Runs one question to its answer; says what happens through `emit`. */
export async function runAgent(input: AgentInput, deps: AgentDeps, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<AgentEnd> {
  const check = () => {
    if (signal?.aborted) throw new Stopped();
  };
  const step = async (call: DeskChatToolCall): Promise<Reading & { brief: string }> => {
    const s: AgentStep = { id: randomUUID(), call, status: "running", brief: deps.describe?.(call) ?? call.name, text: "", read: [] };
    emit({ type: "step", step: s });
    const failed = (why: string): Reading => ({ ok: false, text: `error: ${why}`, marks: [], read: [] });
    let run: Reading;
    if (!input.tools.includes(call.name)) run = failed(`${call.name} can't be used here`);
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A tool given up on is told to stop too (Stop stops it as well).
      const own = new AbortController();
      const stopOwn = () => own.abort();
      signal?.addEventListener("abort", stopOwn, { once: true });
      if (signal?.aborted) own.abort();
      const late = new Promise<Reading>(resolve => {
        timer = setTimeout(() => {
          own.abort();
          resolve(failed("the tool took too long: ask for less"));
        }, deps.toolTimeoutMs ?? TOOL_TIMEOUT_MS);
      });
      try {
        run = await Promise.race([deps.runTool(call, own.signal), late]);
      } catch (e) {
        if (signal?.aborted) throw new Stopped();
        run = failed(e instanceof Error ? e.message : String(e));
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stopOwn);
      }
    }
    // Stopped meanwhile: one that answers late says nothing more.
    check();
    emit({ type: "step", step: { ...s, status: run.ok ? "done" : "failed", text: run.text, read: run.read } });
    return { ...run, brief: s.brief };
  };

  try {
    let found: DeskFound[] = [];
    // Evidence first: the loop searches before the model does, for a model without tools
    // and, on a conversation's first question, for one with tools too (small models start
    // from facts instead of guessing, seen with real ones).
    if (input.mode === "found" || (input.mode === "tools" && input.history.length === 0)) {
      const search = async (calls: readonly DeskChatToolCall[]): Promise<DeskFound[]> => {
        const came: DeskFound[] = [];
        for (const call of calls) {
          if (!input.tools.includes(call.name)) continue;
          const run = await step(call);
          if (run.ok) came.push({ label: run.brief.slice(0, 300), text: run.text, marks: run.marks });
        }
        return came;
      };
      // The repositories side by side; what each gave goes in their order, whoever ends first.
      found = foundWithin((await Promise.all(firstSearches(input.issues, input.repos).map(search))).flat());
    }

    let wire: AgentWire[] = [...input.history, { role: "user", content: input.question }];
    for (let round = 0; ; round++) {
      check();
      const offered = input.mode === "tools" && round < DESK_CHAT_ROUNDS ? input.tools : [];
      const body: DeskChatRequest = { panes: input.panes, messages: toRequest(compactWire(wire)), code: { tools: offered, ...(found.length ? { found } : {}) } };
      let text = "";
      let calls: DeskChatToolCall[] | null = null;
      let ended = false;
      for await (const e of deps.post(body, signal)) {
        if (e.event === "context") emit({ type: "context", issues: e.data.issues });
        else if (e.event === "delta") {
          text += e.data.text;
          emit({ type: "delta", text: e.data.text });
        } else if (e.event === "draft") emit({ type: "draft", doc: e.data.doc });
        else if (e.event === "tool_calls") calls = e.data.calls;
        else if (e.event === "done") {
          emit({ type: "done", markdown: e.data.markdown, doc: e.data.doc });
          ended = true;
        } else if (e.event === "error") {
          emit({ type: "error", message: e.data.message });
          return "error";
        } else if (e.event === "off") {
          emit({ type: "off", message: e.data.message });
          return "off";
        }
      }
      check();
      if (ended) return "done";
      // Ended without a word (the server went away), or tools asked for when none were
      // offered (the model doesn't follow): stop here, said by the page (empty message).
      if (!calls?.length || !offered.length) {
        emit({ type: "error", message: "" });
        return "error";
      }
      emit({ type: "reset" });
      wire = [...wire, { role: "assistant", content: text, tool_calls: calls }];
      for (const call of calls) {
        const run = await step(call);
        wire = [...wire, { role: "tool", name: call.name, content: run.text, marks: run.marks, brief: run.brief }];
      }
    }
  } catch (e) {
    if (e instanceof Stopped || signal?.aborted) return "stopped";
    throw e;
  }
}
