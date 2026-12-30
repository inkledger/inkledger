// The Desk chat's agent loop (docs/work/desk.md, batch 4d, the Pi-style harness): one
// state machine; the tools are read by the server (reading.test.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESK_CHAT_ROUNDS, type DeskChatEvent, type DeskChatRequest, type DeskChatToolCall } from "@contracts/deskChat";
import { compactWire, firstSearches, foundWithin, runAgent, searchedFor, type AgentEvent, type AgentWire } from "./agent";
import type { Reading } from "./reading";

const doc = { v: 1 as const, blocks: [] };
const answer = (markdown: string): DeskChatEvent[] => [
  { event: "delta", data: { text: markdown } },
  { event: "done", data: { markdown, doc } },
];
const calls = (...list: DeskChatToolCall[]): DeskChatEvent[] => [{ event: "tool_calls", data: { calls: list } }];

/** A server that answers each round from a script, keeping what was posted. */
function server(rounds: (body: DeskChatRequest, n: number) => DeskChatEvent[]) {
  const posted: DeskChatRequest[] = [];
  return {
    posted,
    post: async function* (body: DeskChatRequest) {
      posted.push(structuredClone(body));
      yield* rounds(body, posted.length - 1);
    },
  };
}

/** A conversation already under way: no evidence is gathered first (that has its own tests). */
const earlier = [
  { role: "user" as const, content: "Which one first?" },
  { role: "assistant" as const, content: "APP-400." },
];
const base = { history: [], question: "Is APP-400 solved?", panes: [], tools: ["code_grep", "code_read", "code_git"] as const, repos: ["app"], issues: [{ key: "APP-400", title: "Stock goes below zero" }] };

const MARK = { key: "1.1.0123456789ab", rulesId: "0123456789ab" };
const came = (text: string, more: Partial<Reading> = {}): Reading => ({ ok: true, text, marks: [MARK], read: [], ...more });

describe("runAgent", () => {
  it("a tool round: the call runs here, its result goes back, then the answer", async () => {
    const s = server((_, n) => (n === 0 ? calls({ name: "code_grep", arguments: { pattern: "APP-400" } }) : answer("Solved in **APP-400**.")));
    const ran: DeskChatToolCall[] = [];
    const events: AgentEvent[] = [];
    const end = await runAgent(
      { ...base, history: earlier, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        runTool: async call => {
          ran.push(call);
          return came("src/Stock.kt:12: // APP-400");
        },
      },
      e => events.push(e),
    );
    expect(end).toBe("done");
    expect(ran).toEqual([{ name: "code_grep", arguments: { pattern: "APP-400" } }]);
    expect(s.posted[1].messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant", "tool"]);
    expect(s.posted[1].messages[4]).toEqual({ role: "tool", name: "code_grep", content: "src/Stock.kt:12: // APP-400", marks: [MARK] });
    expect(s.posted[0].code?.tools).toEqual(["code_grep", "code_read", "code_git"]);
    expect(events.filter(e => e.type === "step").map(e => e.type === "step" && e.step.status)).toEqual(["running", "done"]);
    expect(events.at(-1)).toMatchObject({ type: "done", markdown: "Solved in **APP-400**." });
  });

  it("after the last round the model gets no tools and must answer", async () => {
    const s = server((body, n) => (body.code?.tools.length ? calls({ name: "code_grep", arguments: { pattern: `q${n}` } }) : answer("Here is what I found.")));
    const end = await runAgent({ ...base, tools: [...base.tools], mode: "tools" }, { post: body => s.post(body), runTool: async () => came("nothing") }, () => {});
    expect(end).toBe("done");
    expect(s.posted).toHaveLength(DESK_CHAT_ROUNDS + 1);
    expect(s.posted.at(-1)?.code?.tools).toEqual([]);
  });

  it("a model that keeps calling tools without any to call ends, never loops", async () => {
    const s = server(() => calls({ name: "code_grep", arguments: { pattern: "x" } }));
    const events: AgentEvent[] = [];
    const end = await runAgent({ ...base, tools: [...base.tools], mode: "tools" }, { post: body => s.post(body), runTool: async () => came("x") }, e => events.push(e));
    expect(end).toBe("error");
    expect(s.posted.length).toBeLessThanOrEqual(DESK_CHAT_ROUNDS + 1);
  });

  it("Stop between steps: no further round is asked", async () => {
    const stop = new AbortController();
    const s = server(() => calls({ name: "code_grep", arguments: { pattern: "x" } }));
    const end = await runAgent(
      { ...base, history: earlier, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        runTool: async () => {
          stop.abort();
          return came("x");
        },
      },
      () => {},
      stop.signal,
    );
    expect(end).toBe("stopped");
    expect(s.posted).toHaveLength(1);
  });

  it("a tool that fails tells the model why; it isn't the end", async () => {
    const s = server((_, n) => (n === 0 ? calls({ name: "code_read", arguments: { file_path: "../x" } }) : answer("ok")));
    const end = await runAgent({ ...base, tools: [...base.tools], mode: "tools" }, { post: body => s.post(body), runTool: async () => came("error: the path leaves the repository", { ok: false, marks: [] }) }, () => {});
    expect(end).toBe("done");
    expect(s.posted[1].messages[2]).toMatchObject({ role: "tool", content: "error: the path leaves the repository" });
  });

  it("without tool support: the loop searches first and sends what it found, with what it was read from", async () => {
    const s = server(() => answer("From what was found: solved."));
    const asked: DeskChatToolCall[] = [];
    await runAgent(
      { ...base, tools: [...base.tools], mode: "found" },
      {
        post: body => s.post(body),
        runTool: async call => {
          asked.push(call);
          return call.name === "code_grep" ? came("src/Stock.kt:12: // APP-400 stock") : came("error: not now", { ok: false, marks: [] });
        },
        describe: call => call.name,
      },
      () => {},
    );
    expect(asked[0]).toEqual({ name: "code_grep", arguments: { pattern: "APP-400", "-i": true, output_mode: "content", head_limit: 20, path: "/inkledger/app/" } });
    expect(asked[1]).toEqual({ name: "code_git", arguments: { command: "log -n 20 -i --grep='APP-400'", repo: "app" } });
    expect(s.posted).toHaveLength(1);
    expect(s.posted[0].code).toEqual({ tools: [], found: [1, 2].map(() => ({ label: "code_grep", text: "src/Stock.kt:12: // APP-400 stock", marks: [MARK] })) });
  });

  it("the server is always told the page can have code read: with none in reach it says why", async () => {
    const s = server(() => answer("I can't see the code."));
    await runAgent({ ...base, tools: [], repos: [], mode: "none" }, { post: body => s.post(body), runTool: () => Promise.reject(new Error("not asked")) }, () => {});
    expect(s.posted.map(b => b.code)).toEqual([{ tools: [] }]);
  });
});

describe("runAgent: a tool given up on", () => {
  it("is told to stop when it takes too long", async () => {
    let seen: AbortSignal | undefined;
    const s = server((_, n) => (n === 0 ? calls({ name: "code_grep", arguments: { pattern: "APP-400" } }) : answer("Too slow to say.")));
    const end = await runAgent(
      { ...base, history: earlier, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        toolTimeoutMs: 20,
        runTool: (_call, signal) => {
          seen = signal;
          return new Promise(() => {});
        },
      },
      () => {},
    );
    expect(end).toBe("done");
    expect(seen?.aborted).toBe(true);
    expect(s.posted[1].messages.at(-1)).toMatchObject({ role: "tool", content: "error: the tool took too long: ask for less" });
  });
});

describe("runAgent: evidence first, also for a model with tools", () => {
  it("before the first round the loop itself searches the key and the title's words (code and commits), and sends the hits with the tools", async () => {
    const s = server(() => answer("Solved by 1a2b."));
    const asked: DeskChatToolCall[] = [];
    await runAgent(
      { ...base, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        runTool: async call => {
          asked.push(call);
          return came(call.name === "code_git" ? "1a2b 2026-11-02 fix(stock): never below zero" : "(no match)");
        },
      },
      () => {},
    );
    expect(asked).toEqual(firstSearches(base.issues, base.repos).flat());
    expect(s.posted[0].code?.tools).toEqual(["code_grep", "code_read", "code_git"]);
    expect(JSON.stringify(s.posted[0].code?.found)).toContain("fix(stock): never below zero");
  });

  it("a follow-up question doesn't search again", async () => {
    const s = server(() => answer("ok"));
    const asked: string[] = [];
    await runAgent(
      { ...base, history: [{ role: "user", content: "Is APP-400 solved?" }, { role: "assistant", content: "Yes." }], tools: [...base.tools], mode: "tools" },
      { post: body => s.post(body), runTool: async call => (asked.push(call.name), came("x")) },
      () => {},
    );
    expect(asked).toEqual([]);
  });
});

/** A promise the test settles itself. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>(done => (resolve = done));
  return { promise, resolve };
}

describe("runAgent: the first searches through several repositories", () => {
  afterEach(() => void vi.useRealTimers());
  const repos = ["a", "b", "c"];
  const repoOf = (call: DeskChatToolCall) => String(call.arguments.repo ?? call.arguments.path).replace(/^\/inkledger\/|\/$/g, "");
  const describeCall = (call: DeskChatToolCall) => `${repoOf(call)} ${call.name} ${String(call.arguments.pattern ?? call.arguments.command)}`;

  it("go side by side, each one's in order, and what was found is sent in the repositories' order whoever ends first", async () => {
    const s = server(() => answer("Solved."));
    const slow = deferred<void>();
    const asked: string[] = [];
    const underway = new Set<string>();
    const ended = runAgent(
      { ...base, repos, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        runTool: async call => {
          const repo = repoOf(call);
          expect(underway.has(repo), `one at a time in ${repo}`).toBe(false);
          underway.add(repo);
          asked.push(describeCall(call));
          // The first repository ends after both the others have.
          if (repo === "a") await slow.promise;
          underway.delete(repo);
          if (asked.filter(a => !a.startsWith("a ")).length === 8 && !underway.has("b") && !underway.has("c")) slow.resolve();
          return came(`found in ${repo}`);
        },
        describe: describeCall,
      },
      () => {},
    );
    expect(asked.map(a => a[0])).toEqual(repos);
    expect(await ended).toBe("done");
    const inOrder = firstSearches(base.issues, repos).flat().map(describeCall);
    expect(inOrder).toHaveLength(12);
    for (const repo of repos) expect(asked.filter(a => a.startsWith(`${repo} `))).toEqual(inOrder.filter(a => a.startsWith(`${repo} `)));
    expect(asked).not.toEqual(inOrder);
    expect(s.posted[0].code?.found?.map(f => f.label)).toEqual(inOrder);
  });

  it("Stop reaches every one of them: no other search, no other word, not even from one that answers late", async () => {
    vi.useFakeTimers();
    const s = server(() => answer("never asked"));
    const stop = new AbortController();
    const late = deferred<Reading>();
    const signals: (AbortSignal | undefined)[] = [];
    const events: AgentEvent[] = [];
    const ended = runAgent(
      { ...base, repos, tools: [...base.tools], mode: "tools" },
      {
        post: body => s.post(body),
        runTool: (call, signal) => {
          signals.push(signal);
          if (repoOf(call) === "b") return late.promise;
          return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
        },
      },
      e => events.push(e),
      stop.signal,
    );
    expect(signals).toHaveLength(3);
    stop.abort();
    expect(await ended).toBe("stopped");
    expect(signals.every(x => x?.aborted)).toBe(true);
    late.resolve(came("too late"));
    await vi.runAllTimersAsync();
    expect(signals).toHaveLength(3);
    expect(events.map(e => e.type === "step" && e.step.status)).toEqual(["running", "running", "running"]);
    expect(s.posted).toEqual([]);
  });
});

describe("compactWire", () => {
  const tool = (n: number, size: number): AgentWire => ({ role: "tool", name: "code_read", content: "x".repeat(size), marks: [], brief: `read f${n}.kt lines 1–200` });
  it("under the budget nothing changes", () => {
    const wire: AgentWire[] = [{ role: "user", content: "q" }, tool(1, 100), tool(2, 100)];
    expect(compactWire(wire, 1_000, 2)).toEqual(wire);
  });

  it("over it, old results become their one line; the last few stay whole", () => {
    const wire: AgentWire[] = [{ role: "user", content: "q" }, tool(1, 5_000), tool(2, 5_000), tool(3, 5_000), tool(4, 5_000)];
    const out = compactWire(wire, 12_000, 2);
    expect(out.map(m => (m.role === "tool" ? m.content.length : 0))).toEqual([0, expect.any(Number), expect.any(Number), 5_000, 5_000]);
    expect(out[1]).toMatchObject({ content: "read f1.kt lines 1–200 (elided)" });
    expect(out[2]).toMatchObject({ content: "read f2.kt lines 1–200 (elided)" });
    // The last ones are kept whole even when alone they pass the budget.
    expect(compactWire([tool(1, 9_000), tool(2, 9_000)], 1_000, 2).map(m => m.content.length)).toEqual([9_000, 9_000]);
  });

  it("the latest round's results all stay whole, however many: the model hasn't read them yet", () => {
    const round: AgentWire = { role: "assistant", content: "", tool_calls: [1, 2, 3, 4, 5].map(n => ({ name: "code_read", arguments: { file_path: `f${n}.kt` } })) };
    const wire: AgentWire[] = [{ role: "user", content: "q" }, round, ...[1, 2, 3, 4, 5].map(n => tool(n, 10_000))];
    expect(compactWire(wire).map(m => m.content.length)).toEqual([1, 0, 10_000, 10_000, 10_000, 10_000, 10_000]);
    // An earlier round's results still go first.
    const later: AgentWire[] = [...wire, round, ...[6, 7, 8, 9, 10].map(n => tool(n, 1_000))];
    const out = compactWire(later);
    expect(out.slice(2, 4).every(m => m.content.endsWith("(elided)"))).toBe(true);
    expect(out.slice(8).map(m => m.content.length)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
  });
});

describe("what the loop searches by itself", () => {
  it("each key, then the title's distinctive words", () => {
    expect(searchedFor([{ key: "APP-400", title: "Inventario: la giacenza va sotto zero dopo il reso" }])).toEqual({ keys: ["APP-400"], words: ["inventario", "giacenza"] });
  });

  it("the repositories of the issues' projects, three at most; every one at once when none is linked", () => {
    const issues = [{ key: "acme/web#1", title: "" }];
    expect(firstSearches(issues, []).flat().map(c => c.arguments)).toEqual([
      { pattern: "acme/web#1", "-i": true, output_mode: "content", head_limit: 20 },
      { command: "log -n 20 -i --grep='acme/web#1'" },
    ]);
    expect(new Set(firstSearches(issues, ["a", "b", "c", "d"]).flat().map(c => c.arguments.repo ?? c.arguments.path))).toEqual(new Set(["/inkledger/a/", "a", "/inkledger/b/", "b", "/inkledger/c/", "c"]));
  });

  it("a key is looked for as it is written, never as a regular expression nor out of its quotes", () => {
    const [grep, log] = firstSearches([{ key: "a.b/c(d)#1'--output=x", title: "" }], []).flat();
    expect(grep.arguments.pattern).toBe("a\\.b/c\\(d\\)#1'--output=x");
    expect(log.arguments.command).toBe("log -n 20 -i --grep='a.b/c(d)#1--output=x'");
  });

  it("what was found is sent while there is room, the last cut and saying so, nothing over the cap", () => {
    const item = (label: string, text: string) => ({ label, text, marks: [MARK] });
    const kept = foundWithin([item("a", "x\n".repeat(200)), item("empty", " "), item("b", "y\n".repeat(2_000)), item("c", "z")], 2_000);
    expect(kept.map(f => f.label)).toEqual(["a", "b"]);
    expect(kept[1].text).toContain("cut here");
    expect(kept.reduce((n, f) => n + f.label.length + f.text.length, 0)).toBeLessThanOrEqual(2_000);
  });
});
