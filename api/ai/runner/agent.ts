// Claude Code on the runner, through the Agent SDK (docs/work/ai-layer.md §4, batch 6). The same rules as
// on a person's desktop (src-tauri/src/ai_local/stream.rs), from the same evidence: only Read, Grep and
// Glob; reads only inside the run's folder (dontAsk denies the rest, deny rules for the paths never read,
// though the checkout no longer holds them); no settings, skills, MCP servers or memory loaded; nothing
// of the runner's environment but PATH; the session not kept. Every call is watched in the SDK's own
// stream, never taken on the model's word: a tool the run shouldn't have, or a successful read of a
// path it may not read, ends the run at once.
import { isAbsolute, join, relative } from "node:path";
import type { McpSdkServerConfigWithInstance, Options } from "@anthropic-ai/claude-agent-sdk";
import type { LocalObserved } from "@contracts/aiLocal";
import { dataServer, dataToolNames } from "./dataTools";
import { deniedPath } from "./git";
import { DATA_SERVER, type RunnerEvent, type RunnerFailure, type RunnerJob, type RunnerUsage } from "./protocol";

/** The tools a run has (Claude Code's own name for the structured answer included), and nothing else. */
export const AGENT_TOOLS = ["Glob", "Grep", "Read", "StructuredOutput"] as const;
const HIDDEN = ["Bash", "BashOutput", "KillShell", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "Skill", "SlashCommand"];

/** What query() is to a run: the SDK's, or a stand-in in tests. */
export type AgentQuery = (p: { prompt: string; options: Options }) => AsyncIterable<unknown>;

export type AgentDirs = {
  /** The run's working folder: the repositories as its subfolders, by label, and nothing else */
  cwd: string;
  /** HOME and Claude Code's config for this run only */
  home: string;
  tmp: string;
};

/** Deny rules for the paths never read, absolute ("//…") under each repository. */
export function denyRules(job: Pick<RunnerJob, "deny" | "repos">, cwd: string): string[] {
  const abs = (p: string) => "/" + join(cwd, p);
  return job.deny.flatMap((g) => (g.includes("/") && !g.startsWith("**/") ? job.repos.map((r) => `Read(${abs(join(r.label, g))})`) : [`Read(${abs(join("**", g.replace(/^\*\*\//, "")))})`]));
}

/**
 * The SDK's options for one run: pure, so what a run may do is read here and tested as such.
 * `env` replaces the environment (the SDK doesn't merge it): the job's key, and nothing of the runner's.
 * MCP: none, unless the job brings databases (`data`) and the runner its "ikl-db" server for them; then
 * that server alone (strict: no other config is read) and its tools allowed by name, nothing else of MCP.
 */
export function agentOptions(
  job: RunnerJob,
  dirs: AgentDirs,
  abortController: AbortController,
  o: { path: string; claudeApiUrl?: string | null; executable?: string | null; stderr?: (s: string) => void; data?: McpSdkServerConfigWithInstance | null },
): Options {
  const dataTools = o.data ? dataToolNames(job.data) : [];
  return {
    cwd: dirs.cwd,
    abortController,
    model: job.model,
    tools: ["Read", "Grep", "Glob"],
    disallowedTools: [...HIDDEN, ...(dataTools.length ? [] : ["mcp__*"]), ...denyRules(job, dirs.cwd)],
    ...(dataTools.length ? { allowedTools: dataTools } : {}),
    permissionMode: "dontAsk",
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: o.data && dataTools.length ? { [DATA_SERVER]: o.data } : {},
    persistSession: false,
    maxTurns: job.maxTurns,
    maxBudgetUsd: job.maxBudgetUsd,
    systemPrompt: { type: "preset", preset: "claude_code", append: job.system },
    outputFormat: { type: "json_schema", schema: job.schema },
    env: {
      PATH: o.path,
      HOME: dirs.home,
      CLAUDE_CONFIG_DIR: join(dirs.home, ".claude"),
      TMPDIR: dirs.tmp,
      LANG: "C.UTF-8",
      ANTHROPIC_API_KEY: job.apiKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      // Only a test's stand-in for Anthropic (AI_RUNNER_CLAUDE_URL); never from a job.
      ...(o.claudeApiUrl ? { ANTHROPIC_BASE_URL: o.claudeApiUrl } : {}),
    },
    ...(o.executable ? { pathToClaudeCodeExecutable: o.executable } : {}),
    ...(o.stderr ? { stderr: o.stderr } : {}),
  };
}

type Json = Record<string, unknown>;
/** Anthropic refusing the key (or its account): never worth another try with the same key. */
const CREDENTIAL_ERRORS = ["authentication_failed", "no_credential", "billing_error", "oauth_org_not_allowed", "account_on_hold", "cloud_credential_error"];
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const contentOf = (m: Json): Json[] => {
  const msg = m.message;
  return isObj(msg) && Array.isArray(msg.content) ? msg.content.filter(isObj) : [];
};

/** Why a run stopped while under way. */
class Stop extends Error {
  readonly code: RunnerFailure;
  constructor(code: RunnerFailure) {
    super(code);
    this.code = code;
  }
}

/** The SDK's stream, watched: what the run may call and read, what it used, how it ended. */
export class Observer {
  readonly observed: LocalObserved[] = [];
  /** Calls of the database tools (answered by the server: never file reads) */
  dataCalls = 0;
  usage: RunnerUsage | null = null;
  costUsd = 0;
  turns = 0;
  result: unknown = undefined;
  ended: RunnerFailure | null = null;
  private initSeen = false;
  private apiError: string | null = null;
  private readonly pending = new Map<string, { tool: string; input: Json }>();

  private readonly cwd: string;
  private readonly labels: readonly string[];
  private readonly deny: readonly string[];
  /** The database tools this run has (none without databases) */
  private readonly dataTools: readonly string[];

  constructor(cwd: string, labels: readonly string[], deny: readonly string[], dataTools: readonly string[] = []) {
    this.cwd = cwd;
    this.labels = labels;
    this.deny = deny;
    this.dataTools = dataTools;
  }

  /** One message of the stream; throws Stop when the run must end now. */
  take(m: unknown): void {
    if (!isObj(m)) return;
    if (m.type === "system" && m.subtype === "init") return this.init(m);
    if (m.type === "system" && m.subtype === "api_retry") return this.retry(m);
    if (m.type === "assistant") return this.assistant(m);
    if (m.type === "user") return this.user(m);
    if (m.type === "result") return this.end(m);
  }

  private init(m: Json): void {
    this.initSeen = true;
    const tools = Array.isArray(m.tools) ? m.tools.map(str).sort() : [];
    const mcp = Array.isArray(m.mcp_servers) ? m.mcp_servers : null;
    // Exactly the file tools, the answer's and the run's database tools; MCP: the run's own server alone, connected.
    const servers = (mcp ?? []).map((s) => (isObj(s) ? `${str(s.name)}:${str(s.status)}` : "?"));
    const expected = this.dataTools.length ? [`${DATA_SERVER}:connected`] : [];
    if (tools.join() !== [...AGENT_TOOLS, ...this.dataTools].sort().join() || mcp === null || servers.join() !== expected.join()) throw new Stop("agent");
  }

  /** Claude Code tries a refused key again, for minutes: a key refused once is refused, the run ends now. */
  private retry(m: Json): void {
    if (CREDENTIAL_ERRORS.includes(str(m.error)) || m.error_status === 401 || m.error_status === 403) throw new Stop("credential");
  }

  private assistant(m: Json): void {
    if (typeof m.error === "string") this.apiError = m.error;
    this.turns++;
    for (const c of contentOf(m)) {
      if (c.type !== "tool_use") continue;
      const name = str(c.name);
      if (!this.initSeen) throw new Stop("agent");
      // A database call is the server's to answer and count: no file is read by it.
      if (this.dataTools.includes(name)) {
        this.dataCalls++;
        continue;
      }
      if (!(AGENT_TOOLS as readonly string[]).includes(name)) throw new Stop("agent");
      if (name === "StructuredOutput") continue;
      this.pending.set(str(c.id), { tool: name, input: isObj(c.input) ? c.input : {} });
    }
  }

  private user(m: Json): void {
    const tur = isObj(m.tool_use_result) ? m.tool_use_result : null;
    for (const c of contentOf(m)) {
      if (c.type !== "tool_result") continue;
      const call = this.pending.get(str(c.tool_use_id));
      if (!call) continue;
      this.pending.delete(str(c.tool_use_id));
      if (c.is_error === true) {
        this.note(call.tool, str(call.input[call.tool === "Read" ? "file_path" : "path"]), false, "asked");
        continue;
      }
      for (const [path, via] of resultPaths(call.tool, call.input, tur, textOf(c))) this.note(call.tool, path, true, via);
    }
  }

  private end(m: Json): void {
    const u = isObj(m.usage) ? m.usage : {};
    const n = (k: string) => {
      const v = u[k];
      return typeof v === "number" ? v : 0;
    };
    this.usage = { inputUnits: n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens"), outputUnits: n("output_tokens") };
    this.costUsd = typeof m.total_cost_usd === "number" ? m.total_cost_usd : 0;
    if (typeof m.num_turns === "number") this.turns = m.num_turns;
    const api = str(m.api_error) || this.apiError || "";
    const reason = str(m.terminal_reason);
    if (m.subtype === "success" && m.is_error !== true) {
      if (isObj(m.structured_output)) this.result = m.structured_output;
      else this.ended = "badOutput";
      return;
    }
    if (CREDENTIAL_ERRORS.includes(api)) this.ended = "credential";
    else if (api === "rate_limit" || api === "overloaded") this.ended = "rateLimited";
    else if (api === "server_error") this.ended = "unreachable";
    else if (m.subtype === "error_max_turns" || m.subtype === "error_max_budget_usd" || reason === "max_turns" || reason === "budget_exhausted") this.ended = "tooLong";
    else if (m.subtype === "error_max_structured_output_retries" || reason === "structured_output_retry_exhausted") this.ended = "badOutput";
    else this.ended = "agent";
  }

  /** A call recorded; a successful one on a denied path, or outside the run's repositories, ends the run. */
  private note(tool: string, raw: string, ok: boolean, via: LocalObserved["via"]): void {
    const placed = this.place(raw);
    this.observed.push({ tool, root: placed.root, path: placed.path, ok, via });
    if (ok && (placed.outside || deniedPath(placed.path, this.deny))) throw new Stop("agent");
  }

  /** A path as the run's repository label and the path inside it ("" root: outside every repository). */
  private place(raw: string): { root: string; path: string; outside: boolean } {
    const abs = isAbsolute(raw) ? raw : join(this.cwd, raw);
    const rel = relative(this.cwd, abs).split("\\").join("/");
    const [label, ...rest] = rel.split("/");
    if (rel.startsWith("..") || isAbsolute(rel) || !this.labels.includes(label ?? "")) return { root: "", path: raw, outside: true };
    return { root: label ?? "", path: rest.join("/"), outside: false };
  }
}

const textOf = (c: Json): string => {
  const v = c.content;
  if (typeof v === "string") return v;
  return Array.isArray(v) ? v.filter(isObj).map((p) => str(p.text)).join("\n") : "";
};

const GREP_LINE = /^((?:[A-Za-z]:)?[^:]+?):(\d+)[:-]/;

/** The paths a successful call returned: the file read, the files a search hit, the names a listing gave. */
function resultPaths(tool: string, input: Json, tur: Json | null, text: string): [string, LocalObserved["via"]][] {
  const names = (via: LocalObserved["via"]): [string, LocalObserved["via"]][] => (tur && Array.isArray(tur.filenames) ? tur.filenames.map(str).filter(Boolean).map((s) => [s, via]) : []);
  if (tool === "Read") {
    const file = tur && isObj(tur.file) ? str(tur.file.filePath) : "";
    const p = file || str(input.file_path);
    return p ? [[p, "read"]] : [];
  }
  if (tool === "Glob") {
    const out = names("listed");
    return out.length ? out : text.split("\n").map((l) => l.trim()).filter((l) => isAbsolute(l)).map((l) => [l, "listed"]);
  }
  if (tool === "Grep") {
    const body = tur && typeof tur.content === "string" ? tur.content : text;
    const hits = body
      .split("\n")
      .map((l) => GREP_LINE.exec(l)?.[1] ?? "")
      .filter((p) => isAbsolute(p));
    return [...names("hit"), ...hits.map((p): [string, LocalObserved["via"]] => [p, "hit"])];
  }
  return [];
}

/**
 * One run of the agent over the job's checkouts (already in `dirs.cwd`, by label), to its end:
 * the plan, or why not. Aborting `abort` (the request gone, the time up) stops Claude Code.
 */
export async function runAgent(
  job: RunnerJob,
  dirs: AgentDirs,
  o: { query: AgentQuery; abort: AbortController; path: string; claudeApiUrl?: string | null; executable?: string | null; onTurn?: (turns: number) => void; dataFetch?: typeof fetch },
): Promise<Extract<RunnerEvent, { type: "done" | "failed" }>> {
  const observer = new Observer(
    dirs.cwd,
    job.repos.map((r) => r.label),
    job.deny,
    dataToolNames(job.data),
  );
  let stderr = "";
  const data = job.data ? dataServer(job.data, { fetch: o.dataFetch, signal: o.abort.signal }) : null;
  const options = agentOptions(job, dirs, o.abort, { path: o.path, claudeApiUrl: o.claudeApiUrl, executable: o.executable, stderr: (s) => (stderr = (stderr + s).slice(-4_000)), data });
  const failed = (code: RunnerFailure): Extract<RunnerEvent, { type: "failed" }> => ({ type: "failed", code, repo: null, usage: observer.usage });
  try {
    for await (const m of o.query({ prompt: job.prompt, options })) {
      const before = observer.turns;
      observer.take(m);
      if (observer.turns !== before) o.onTurn?.(observer.turns);
    }
  } catch (e) {
    o.abort.abort();
    if (e instanceof Stop) return failed(e.code);
    if (o.abort.signal.reason === "timeout") return failed("timeout");
    if (o.abort.signal.aborted) return failed("cancelled");
    console.warn(`[ai-runner] run ${job.runId}: Claude Code failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}${stderr ? " | " + stderr.slice(-300) : ""}`);
    return failed("agent");
  }
  if (o.abort.signal.aborted) return failed(o.abort.signal.reason === "timeout" ? "timeout" : "cancelled");
  if (observer.ended) return failed(observer.ended);
  if (observer.result === undefined) return failed("badOutput");
  return { type: "done", result: observer.result, usage: observer.usage ?? { inputUnits: 0, outputUnits: 0 }, costUsd: observer.costUsd, turns: observer.turns, observed: observer.observed, repos: [], dataCalls: observer.dataCalls };
}
