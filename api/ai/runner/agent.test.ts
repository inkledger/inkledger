import { describe, expect, it } from "vitest";
import { agentOptions, denyRules, Observer, runAgent, type AgentQuery } from "./agent";
import type { RunnerJob } from "./protocol";

// What a run on the runner may do, read from the options it is given, and how its stream is watched
// (the same evidence the desktop app uses: src-tauri/src/ai_local/stream.rs).
const job: RunnerJob = {
  runId: 7,
  apiKey: "sk-ant-test-key",
  model: "claude-opus-5-5",
  system: "PLAYBOOK",
  prompt: "Plan the issue",
  schema: { type: "object" },
  deny: ["secrets/**", "*.p12", "**/*.pem"],
  repos: [
    { label: "shop", url: "ssh://git@10.0.0.7:22/shop.git", host: "10.0.0.7", ip: "10.0.0.7", port: 22, hostKey: "ssh-ed25519 AAAA", privateKey: "k", branch: null },
    { label: "api", url: "ssh://git@10.0.0.8:22/api.git", host: "10.0.0.8", ip: "10.0.0.8", port: 22, hostKey: "ssh-ed25519 AAAA", privateKey: "k", branch: "main" },
  ],
  maxTurns: 40,
  maxBudgetUsd: 3,
  timeoutMs: 600_000,
};
const dirs = { cwd: "/r/run-7/repos", home: "/r/run-7/home", tmp: "/r/run-7/tmp" };

const init = (tools = ["Glob", "Grep", "Read", "StructuredOutput"], mcp: unknown = []) => ({ type: "system", subtype: "init", tools, mcp_servers: mcp });
const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const answer = (id: string, tur: unknown, isError = false) => ({ type: "user", tool_use_result: tur, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "…" }] } });
const success = (out: unknown = { summary: "ok" }) => ({ type: "result", subtype: "success", is_error: false, num_turns: 3, total_cost_usd: 0.42, structured_output: out, usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } });

describe("the runner's agent", () => {
  it("is given Read, Grep and Glob only, no settings, MCP or memory, the run's folder, the job's key and nothing of the runner's environment", () => {
    process.env.DATABASE_URL = "postgres://never-passed";
    const o = agentOptions(job, dirs, new AbortController(), { path: "/usr/bin:/bin" });
    expect(o.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.mcpServers).toEqual({});
    expect(o.persistSession).toBe(false);
    expect(o.allowedTools).toBeUndefined();
    expect(o.additionalDirectories).toBeUndefined();
    expect(o.cwd).toBe("/r/run-7/repos");
    expect(o.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit", "WebFetch", "WebSearch", "Task", "Agent", "mcp__*"]));
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "PLAYBOOK" });
    expect(o.outputFormat).toEqual({ type: "json_schema", schema: { type: "object" } });
    expect(o.maxTurns).toBe(40);
    expect(o.maxBudgetUsd).toBe(3);
    expect(Object.keys(o.env ?? {}).sort()).toEqual(
      ["ANTHROPIC_API_KEY", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER", "DISABLE_ERROR_REPORTING", "DISABLE_TELEMETRY", "HOME", "LANG", "PATH", "TMPDIR"].sort(),
    );
    expect(o.env?.ANTHROPIC_API_KEY).toBe("sk-ant-test-key");
    expect(o.env?.HOME).toBe("/r/run-7/home");
    expect(JSON.stringify(o)).not.toContain("never-passed");
    // A stand-in for Anthropic only when the runner was started with one (tests).
    expect(agentOptions(job, dirs, new AbortController(), { path: "/bin", claudeApiUrl: "http://127.0.0.1:9" }).env?.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9");
  });

  it("deny rules: absolute, under each repository for a rooted glob, anywhere for a name", () => {
    expect(denyRules(job, dirs.cwd)).toEqual(["Read(//r/run-7/repos/shop/secrets/**)", "Read(//r/run-7/repos/api/secrets/**)", "Read(//r/run-7/repos/**/*.p12)", "Read(//r/run-7/repos/**/*.pem)"]);
  });

  it("the stream watched: reads placed by repository, a refused one kept as asked, usage and the plan taken from the end", () => {
    const o = new Observer(dirs.cwd, ["shop", "api"], job.deny);
    for (const m of [
      init(),
      call("1", "Read", { file_path: "/r/run-7/repos/shop/src/app.ts" }),
      answer("1", { file: { filePath: "/r/run-7/repos/shop/src/app.ts" } }),
      call("2", "Grep", { pattern: "lot", path: "/r/run-7/repos/api" }),
      answer("2", { filenames: ["/r/run-7/repos/api/lots.ts"] }),
      call("3", "Read", { file_path: "/etc/passwd" }),
      answer("3", null, true),
      call("4", "StructuredOutput", { summary: "ok" }),
      success(),
    ])
      o.take(m);
    expect(o.observed).toEqual([
      { tool: "Read", root: "shop", path: "src/app.ts", ok: true, via: "read" },
      { tool: "Grep", root: "api", path: "lots.ts", ok: true, via: "hit" },
      { tool: "Read", root: "", path: "/etc/passwd", ok: false, via: "asked" },
    ]);
    expect(o.result).toEqual({ summary: "ok" });
    expect(o.usage).toEqual({ inputUnits: 1600, outputUnits: 200 });
    expect(o.costUsd).toBe(0.42);
    expect(o.ended).toBeNull();
  });

  it("stopped at once: another tool, an MCP server, a read outside the repositories or of a denied path", () => {
    const stops = (msgs: unknown[]) => {
      const o = new Observer(dirs.cwd, ["shop"], job.deny);
      try {
        for (const m of msgs) o.take(m);
        return null;
      } catch (e) {
        return (e as { code?: string }).code ?? "thrown";
      }
    };
    expect(stops([init(["Bash", "Glob", "Grep", "Read", "StructuredOutput"])])).toBe("agent");
    expect(stops([init(undefined, [{ name: "x", status: "connected" }])])).toBe("agent");
    expect(stops([init(undefined, null)])).toBe("agent");
    expect(stops([call("1", "Read", { file_path: "/r/run-7/repos/shop/a" })])).toBe("agent");
    expect(stops([init(), call("1", "Bash", { command: "env" })])).toBe("agent");
    expect(stops([init(), call("1", "Read", { file_path: "/proc/1/environ" }), answer("1", { file: { filePath: "/proc/1/environ" } })])).toBe("agent");
    expect(stops([init(), call("1", "Read", { file_path: "/r/run-7/repos/shop/secrets/db.yml" }), answer("1", {})])).toBe("agent");
    expect(stops([init(), call("1", "Read", { file_path: "/r/run-7/repos/shop/a/.env" }), answer("1", {})])).toBe("agent");
    expect(stops([init(), call("1", "Read", { file_path: "/r/run-7/repos/shop/../../home/.claude/x" }), answer("1", {})])).toBe("agent");
    expect(stops([init(), call("1", "Read", { file_path: "/r/run-7/repos/shop/src/a.ts" }), answer("1", {})])).toBeNull();
  });

  it("how a run ended, in codes: Anthropic refusing the key, busy, out of turns or budget, no plan", () => {
    const ended = (m: Record<string, unknown>) => {
      const o = new Observer(dirs.cwd, ["shop"], []);
      o.take(init());
      o.take(m);
      return o.ended;
    };
    const err = (extra: Record<string, unknown>) => ({ type: "result", subtype: "error_during_execution", is_error: true, usage: {}, ...extra });
    expect(ended(err({ api_error: "authentication_failed" }))).toBe("credential");
    expect(ended(err({ api_error: "rate_limit" }))).toBe("rateLimited");
    expect(ended(err({ api_error: "server_error" }))).toBe("unreachable");
    expect(ended(err({ subtype: "error_max_turns" }))).toBe("tooLong");
    expect(ended(err({ subtype: "error_max_budget_usd" }))).toBe("tooLong");
    expect(ended(err({ subtype: "error_max_structured_output_retries" }))).toBe("badOutput");
    expect(ended(err({}))).toBe("agent");
    expect(ended({ ...success(), structured_output: undefined })).toBe("badOutput");
    // Claude Code would try a refused key again for minutes: the first refusal ends the run.
    const retried = new Observer(dirs.cwd, ["shop"], []);
    retried.take(init());
    expect(() => retried.take({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error_status: 401, error: "authentication_failed" })).toThrow("credential");
    retried.take({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error_status: 529, error: "overloaded" });
    // The key refused shows first on an assistant message; the end says no more than "failed".
    const o = new Observer(dirs.cwd, ["shop"], []);
    o.take(init());
    o.take({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Invalid API key" }] } });
    o.take({ type: "result", subtype: "success", is_error: true, usage: {} });
    expect(o.ended).toBe("credential");
  });

  it("a whole run through a stand-in for the SDK: the plan, or the stop, and the stand-in told to abort", async () => {
    const fake = (msgs: unknown[]): AgentQuery =>
      async function* () {
        for (const m of msgs) yield m;
      };
    const done = await runAgent(job, dirs, { query: fake([init(), success({ summary: "plan" })]), abort: new AbortController(), path: "/bin" });
    expect(done).toMatchObject({ type: "done", result: { summary: "plan" }, turns: 3, usage: { inputUnits: 1600, outputUnits: 200 } });
    const abort = new AbortController();
    const stopped = await runAgent(job, dirs, { query: fake([init(), call("1", "Bash", {})]), abort, path: "/bin" });
    expect(stopped).toEqual({ type: "failed", code: "agent", repo: null, usage: null });
    expect(abort.signal.aborted).toBe(true);
    const none = await runAgent(job, dirs, { query: fake([init()]), abort: new AbortController(), path: "/bin" });
    expect(none).toMatchObject({ type: "failed", code: "badOutput" });
  });

  describe("with databases (the job's data: the run's ikl-db tools)", () => {
    const data = { url: "http://inkledger:47823/api/ai/runs/7/db", token: "t".repeat(43), sources: [{ name: "Orders", rows: true }, { name: "Stock", rows: false }] };
    const withData: RunnerJob = { ...job, data };
    const dbTools = ["mcp__ikl-db__query", "mcp__ikl-db__schema"];

    it("the run's own ikl-db server alone, its two tools allowed by name, nothing else of MCP; without databases none at all", async () => {
      const { dataServer } = await import("./dataTools");
      const server = dataServer(data);
      const o = agentOptions(withData, dirs, new AbortController(), { path: "/bin", data: server });
      expect(o.mcpServers).toEqual({ "ikl-db": server });
      expect(o.strictMcpConfig).toBe(true);
      expect([...(o.allowedTools ?? [])].sort()).toEqual(dbTools);
      expect(o.disallowedTools).not.toContain("mcp__*");
      expect(o.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit", "WebFetch", "WebSearch", "Task", "Agent"]));
      expect(o.tools).toEqual(["Read", "Grep", "Glob"]);
      // The token goes to the server only: never into Claude Code's environment or arguments.
      expect(JSON.stringify(o.env)).not.toContain(data.token);
      // Rows off everywhere: the schema tool only.
      const schemaOnly = { ...data, sources: [{ name: "Stock", rows: false }] };
      expect(agentOptions({ ...job, data: schemaOnly }, dirs, new AbortController(), { path: "/bin", data: dataServer(schemaOnly) }).allowedTools).toEqual(["mcp__ikl-db__schema"]);
      // A job without databases: MCP refused whole, as before.
      const plain = agentOptions(job, dirs, new AbortController(), { path: "/bin", data: null });
      expect(plain.mcpServers).toEqual({});
      expect(plain.allowedTools).toBeUndefined();
      expect(plain.disallowedTools).toContain("mcp__*");
    });

    it("watched: exactly the file tools and the run's database tools, ikl-db connected; a database call counted, never taken for a file read", () => {
      const o = new Observer(dirs.cwd, ["shop"], job.deny, dbTools);
      for (const m of [
        init(["Glob", "Grep", "Read", "StructuredOutput", ...dbTools], [{ name: "ikl-db", status: "connected", source: "sdk" }]),
        call("1", "mcp__ikl-db__schema", { source: "Orders" }),
        answer("1", [{ type: "text", text: "app.orders" }]),
        call("2", "mcp__ikl-db__query", { source: "Orders", sql: "SELECT 1" }),
        answer("2", [{ type: "text", text: "permission denied" }], true),
        call("3", "Read", { file_path: "/r/run-7/repos/shop/src/app.ts" }),
        answer("3", { file: { filePath: "/r/run-7/repos/shop/src/app.ts" } }),
        success(),
      ])
        o.take(m);
      expect(o.dataCalls).toBe(2);
      expect(o.observed).toEqual([{ tool: "Read", root: "shop", path: "src/app.ts", ok: true, via: "read" }]);
      expect(o.result).toEqual({ summary: "ok" });
    });

    it("stopped at once: the database tools without databases, another server, ikl-db not connected, a tool it doesn't have", () => {
      const stops = (tools: string[], msgs: unknown[]) => {
        const o = new Observer(dirs.cwd, ["shop"], job.deny, tools);
        try {
          for (const m of msgs) o.take(m);
          return null;
        } catch (e) {
          return (e as { code?: string }).code ?? "thrown";
        }
      };
      const all = ["Glob", "Grep", "Read", "StructuredOutput", ...dbTools];
      const connected = [{ name: "ikl-db", status: "connected" }];
      expect(stops(dbTools, [init(all, connected)])).toBeNull();
      expect(stops([], [init(all, connected)])).toBe("agent");
      expect(stops([], [init(), call("1", "mcp__ikl-db__schema", { source: "x" })])).toBe("agent");
      expect(stops(dbTools, [init(all, [...connected, { name: "other", status: "connected" }])])).toBe("agent");
      expect(stops(dbTools, [init(all, [{ name: "ikl-db", status: "failed" }])])).toBe("agent");
      expect(stops(dbTools, [init(all, [])])).toBe("agent");
      expect(stops(dbTools, [init(["Glob", "Grep", "Read", "StructuredOutput", "mcp__ikl-db__schema"], connected)])).toBe("agent");
      expect(stops(["mcp__ikl-db__schema"], [init(["Glob", "Grep", "Read", "StructuredOutput", "mcp__ikl-db__schema"], connected), call("1", "mcp__ikl-db__query", { source: "x", sql: "SELECT 1" })])).toBe("agent");
    });

    it("a whole run counts its database calls in the outcome", async () => {
      const fake: AgentQuery = async function* () {
        yield init(["Glob", "Grep", "Read", "StructuredOutput", ...dbTools], [{ name: "ikl-db", status: "connected" }]);
        yield call("1", "mcp__ikl-db__schema", { source: "Orders" });
        yield answer("1", [{ type: "text", text: "…" }]);
        yield success({ summary: "plan" });
      };
      expect(await runAgent(withData, dirs, { query: fake, abort: new AbortController(), path: "/bin" })).toMatchObject({ type: "done", dataCalls: 1, observed: [] });
    });
  });
});
