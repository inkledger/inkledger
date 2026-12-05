// Where a run's database tools on the AI runner ask the server (docs/work/ai-layer.md §4, batch 7):
// POST /api/ai/runs/:runId/db with the run's token as a bearer. No session, no cookie: the token is
// the run's alone (api/ai/data/runAccess.ts). A small body; an unknown run and a wrong token say the same.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { bodyLimit } from "hono/body-limit";
import { serveRunData } from "./runAccess";

/** The callback's path for one run. */
export const runDataPath = (runId: number) => `/api/ai/runs/${runId}/db`;
const BODY_MAX = 64 * 1024;

/** One call, as the runner sends it. */
export async function runDataRequest(runIdRaw: string, auth: string | null | undefined, body: string): Promise<Response> {
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const runId = /^\d{1,12}$/.test(runIdRaw) ? Number(runIdRaw) : 0;
  const token = /^Bearer (\S{32,200})$/.exec(auth ?? "")?.[1];
  if (!runId || !token) return json(404, { error: "not found" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(400, { error: "bad request" });
  }
  const out = await serveRunData(runId, token, parsed);
  if (out.status === 404) return json(404, { error: "not found" });
  if (out.status === 400) return json(400, { error: "bad request" });
  return json(200, out.answer);
}

export function registerRunDataRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  app.post("/api/ai/runs/:runId/db", bodyLimit({ maxSize: BODY_MAX, onError: (c) => c.json({ error: "too large" }, 413) }), async (c) =>
    runDataRequest(c.req.param("runId"), c.req.header("authorization"), await c.req.text()),
  );
}
