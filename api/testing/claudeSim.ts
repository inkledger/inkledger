// A strict stand-in for the Claude API (Messages and Models), for tests and e2e: it answers what
// a test scripted, and refuses with 400 what the real API refuses on current models — sampling
// parameters, thinking that isn't adaptive, a forced tool choice, an assistant prefill, a fallback
// without its beta header or on Haiku — so a request that would fail live fails here too. The key
// comes as x-api-key or as a bearer token (what the SDK sends), never both. Every request is kept
// (headers and body) for tests to read; the key itself is checked, never stored.
// Plain TypeScript with node builtins only: e2e imports it directly (Node strips the types).
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

export const SIM_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export type SimUsage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
/** One scripted answer: text (any stop reason), tool calls, or an HTTP error. */
export type SimTurn =
  | { kind: "text"; text: string; stop?: "end_turn" | "refusal" | "max_tokens"; usage?: SimUsage }
  | { kind: "tools"; text?: string; calls: { name: string; input: Record<string, unknown> }[]; usage?: SimUsage }
  | { kind: "error"; status: number; type: string; message?: string };

/** A request as it arrived: the path, the headers that matter (never the key), the body. */
export type SimRequest = { method: string; path: string; beta: string[]; keyLast4: string | null; credentials: number; body: Record<string, unknown> | null; refused: string | null };

export type ClaudeSim = {
  url: string;
  requests: SimRequest[];
  /** Answers for the next requests to /v1/messages, in order; with none left, a short text. */
  next: (...turns: SimTurn[]) => void;
  reset: () => void;
  close: () => Promise<void>;
  /** A fetch that reaches the simulator only (unit tests run with the network off: vi.stubGlobal("fetch", sim.fetch)). */
  fetch: typeof fetch;
};

/** fetch over node:http to one origin; anything else refused, as the tests' network guard does. */
function fetchTo(origin: string): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) throw new Error(`Network disabled in tests: ${url.origin} is not the Claude simulator`);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
    const body = init?.body == null ? null : typeof init.body === "string" ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
    const signal = init?.signal ?? null;
    signal?.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const req = request(url, { method: init?.method ?? "GET", headers: Object.fromEntries(headers) }, (res) => {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") out.set(k, v);
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode ?? 500, headers: out }));
      });
      req.on("error", reject);
      signal?.addEventListener("abort", () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true });
      req.end(body ?? undefined);
    });
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const DEFAULT_USAGE: SimUsage = { input_tokens: 120, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/** Keywords structured outputs refuse (the SDK's zod helper is meant to strip them and check them itself). */
const UNSUPPORTED_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern", "maxItems", "uniqueItems", "minProperties", "maxProperties"];

/**
 * Why the API would refuse a structured-output schema: an unsupported keyword, an object whose
 * additionalProperties is not false, a minItems above 1, a recursive reference (null: none).
 */
export function schemaProblem(schema: unknown): string | null {
  const defs = isRecord(schema) && isRecord(schema.$defs) ? schema.$defs : {};
  const walk = (node: unknown, refs: readonly string[], at: string): string | null => {
    if (Array.isArray(node)) {
      const list: readonly unknown[] = node;
      for (const [i, n] of list.entries()) {
        const p = walk(n, refs, `${at}[${i}]`);
        if (p) return p;
      }
      return null;
    }
    if (!isRecord(node)) return null;
    for (const k of UNSUPPORTED_KEYWORDS) if (k in node) return `${at}: ${k} is not supported`;
    if (typeof node.minItems === "number" && node.minItems > 1) return `${at}: minItems above 1 is not supported`;
    if (node.type === "object" && node.additionalProperties !== false) return `${at}: additionalProperties must be false`;
    if (typeof node.$ref === "string") {
      const name = node.$ref.replace(/^#\/\$defs\//, "");
      if (refs.includes(name)) return `${at}: recursive schemas are not supported`;
      const p = walk(defs[name], [...refs, name], `$defs.${name}`);
      if (p) return p;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "$defs") continue;
      const p = walk(v, refs, `${at}.${k}`);
      if (p) return p;
    }
    return null;
  };
  return walk(schema, [], "schema");
}

/** Why the real API would refuse this body with a 400 (null: it wouldn't). */
export function refusalOf(body: Record<string, unknown>, beta: string[]): string | null {
  for (const p of ["temperature", "top_p", "top_k"]) if (p in body) return `${p} is not supported on this model`;
  if ("thinking" in body) {
    const th = body.thinking;
    if (!isRecord(th) || th.type !== "adaptive" || "budget_tokens" in th) return "thinking: only adaptive thinking is supported (budget_tokens is rejected)";
  }
  if (isRecord(body.tool_choice) && (body.tool_choice.type === "any" || body.tool_choice.type === "tool")) return "tool_choice: a forced tool is not supported with thinking";
  if (typeof body.model !== "string") return "model: required";
  if (typeof body.max_tokens !== "number" || !Number.isInteger(body.max_tokens) || body.max_tokens < 1) return "max_tokens: required";
  const messages: unknown = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return "messages: at least one";
  const list: readonly unknown[] = messages;
  for (const [i, m] of list.entries()) {
    if (!isRecord(m) || (m.role !== "user" && m.role !== "assistant" && m.role !== "system")) return "messages: role must be user, assistant or system";
    // A mid-conversation system message (every simulated model takes one): after a user message, and last or followed by the assistant.
    if (m.role === "system") {
      const before = list[i - 1];
      const after = list[i + 1];
      if (!isRecord(before) || before.role !== "user") return "messages: a system message must follow a user message";
      if (after !== undefined && (!isRecord(after) || after.role !== "assistant")) return "messages: a system message must be last or followed by the assistant's turn";
    }
    if (typeof m.content !== "string" && !Array.isArray(m.content)) return "messages: content required";
    if (typeof m.content === "string" && m.content.length === 0) return "messages: content may not be empty";
  }
  const first = list[0];
  if (!isRecord(first) || first.role !== "user") return "messages: the first message must be the user's";
  const last = list[list.length - 1];
  if (isRecord(last) && last.role === "assistant") return "messages: prefilling the assistant's turn is not supported on this model";
  if ("system" in body && typeof body.system !== "string" && !Array.isArray(body.system)) return "system: text or blocks";
  if ("fallbacks" in body) {
    if (!beta.includes(FALLBACK_BETA)) return `fallbacks: needs the ${FALLBACK_BETA} beta`;
    if (body.model === "claude-haiku-5-5") return "fallbacks: not available on this model";
  }
  if ("output_config" in body) {
    const oc = body.output_config;
    if (!isRecord(oc)) return "output_config: an object";
    if ("effort" in oc && !EFFORTS.includes(String(oc.effort))) return "output_config.effort: unknown";
    if ("format" in oc && (!isRecord(oc.format) || oc.format.type !== "json_schema" || !isRecord(oc.format.schema))) return "output_config.format: json_schema with a schema";
    if ("format" in oc && isRecord(oc.format)) {
      const p = schemaProblem(oc.format.schema);
      if (p) return `output_config.format.${p}`;
    }
  }
  if ("tools" in body) {
    if (!Array.isArray(body.tools)) return "tools: a list";
    for (const t of body.tools) if (!isRecord(t) || typeof t.name !== "string" || !isRecord(t.input_schema) || t.input_schema.type !== "object") return "tools: name and an object input_schema";
  }
  return null;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "request-id": "req_sim" });
  res.end(JSON.stringify(body));
}
const apiError = (res: ServerResponse, status: number, type: string, message: string) => json(res, status, { type: "error", error: { type, message } });

/** The answer's content blocks and stop reason. */
function blocksOf(turn: Exclude<SimTurn, { kind: "error" }>, n: number) {
  if (turn.kind === "text") return { content: [{ type: "text", text: turn.text }], stop: turn.stop ?? "end_turn" };
  const content: Record<string, unknown>[] = turn.text ? [{ type: "text", text: turn.text }] : [];
  turn.calls.forEach((c, i) => content.push({ type: "tool_use", id: `toolu_sim_${n}_${i}`, name: c.name, input: c.input }));
  return { content, stop: "tool_use" };
}

function sse(res: ServerResponse, model: string, turn: Exclude<SimTurn, { kind: "error" }>, n: number) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": "req_sim" });
  const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { ...DEFAULT_USAGE, ...turn.usage };
  const { content, stop } = blocksOf(turn, n);
  send("message_start", { message: { id: `msg_sim_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
  content.forEach((block, index) => {
    if (block.type === "text") {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      for (const word of String(block.text).split(/(?<= )/)) send("content_block_delta", { index, delta: { type: "text_delta", text: word } });
    } else {
      send("content_block_start", { index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    send("content_block_stop", { index });
  });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  send("message_stop", {});
  res.end();
}

/** Starts the simulator on 127.0.0.1 (a free port unless given), accepting only `keys`. */
export async function startClaudeSim(o: { keys: readonly string[]; port?: number }): Promise<ClaudeSim> {
  const queue: SimTurn[] = [];
  const requests: SimRequest[] = [];
  let n = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://sim");
      // Test control: script answers, read what arrived, start over (e2e drives it over HTTP).
      if (url.pathname === "/__sim/next" && req.method === "POST") {
        const turns = JSON.parse(await readBody(req)) as SimTurn[];
        queue.push(...turns);
        return json(res, 200, { queued: queue.length });
      }
      if (url.pathname === "/__sim/requests") return json(res, 200, requests);
      if (url.pathname === "/__sim/reset" && req.method === "POST") {
        queue.length = 0;
        requests.length = 0;
        return json(res, 200, { reset: true });
      }
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
      const given = [req.headers["x-api-key"], bearer].filter((v): v is string => typeof v === "string" && v.length > 0);
      const key = given[0];
      const beta = String(req.headers["anthropic-beta"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const raw = req.method === "POST" ? await readBody(req) : "";
      const body = ((): Record<string, unknown> | null => {
        try {
          const parsed: unknown = raw ? JSON.parse(raw) : null;
          return isRecord(parsed) ? parsed : null;
        } catch {
          return null;
        }
      })();
      const seen: SimRequest = { method: req.method ?? "", path: url.pathname, beta, keyLast4: typeof key === "string" ? key.slice(-4) : null, credentials: given.length, body, refused: null };
      requests.push(seen);
      const refuse = (why: string) => ((seen.refused = why), apiError(res, 400, "invalid_request_error", why));
      if (!req.headers["anthropic-version"]) return refuse("anthropic-version header required");
      if (given.length > 1) return refuse("one credential only: x-api-key or a bearer token");
      if (typeof key !== "string" || !o.keys.includes(key)) return apiError(res, 401, "authentication_error", "invalid x-api-key");
      const model = /^\/v1\/models\/([^/]+)$/.exec(url.pathname);
      if (model && req.method === "GET") {
        if (!(SIM_MODELS as readonly string[]).includes(decodeURIComponent(model[1]))) return apiError(res, 404, "not_found_error", "model not found");
        return json(res, 200, { type: "model", id: decodeURIComponent(model[1]), display_name: model[1], created_at: "2026-01-01T00:00:00Z" });
      }
      if (url.pathname !== "/v1/messages" || req.method !== "POST") return apiError(res, 404, "not_found_error", "not found");
      if (!body) return refuse("the body must be JSON");
      const why = refusalOf(body, beta);
      if (why) return refuse(why);
      if (!(SIM_MODELS as readonly string[]).includes(String(body.model))) return apiError(res, 404, "not_found_error", "model not found");
      n++;
      const turn: SimTurn = queue.shift() ?? { kind: "text", text: "A simulated answer." };
      if (turn.kind === "error") return apiError(res, turn.status, turn.type, turn.message ?? turn.type);
      if (body.stream === true) return sse(res, String(body.model), turn, n);
      const { content, stop } = blocksOf(turn, n);
      return json(res, 200, { id: `msg_sim_${n}`, type: "message", role: "assistant", model: body.model, content, stop_reason: stop, stop_sequence: null, usage: { ...DEFAULT_USAGE, ...turn.usage } });
    })().catch((e: unknown) => apiError(res, 500, "api_error", e instanceof Error ? e.message : "sim failed"));
  });
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    fetch: fetchTo(url),
    requests,
    next: (...turns) => void queue.push(...turns),
    reset: () => {
      queue.length = 0;
      requests.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
