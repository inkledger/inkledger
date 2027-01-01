// The code an agent reads through its user's key (docs/work/reference-code.md): which repositories the
// server keeps for them, and the read-only tools over them (api/code decides, at each call, and writes
// the reading down). Reading needs no scope of its own: the key reads as its owner may, and an
// administrator opened each repository to their role or team. A refusal is an answer like the others.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { CODE_CALLS, leaveCode, moreCode, readCode, sourcesOf, ticketSchema } from "../code";
import { AGENT_BASE, answer, asOwner, badBody, badInput, badKey, bodyOf, type C } from "./http";
import { agentKeyUser } from "./keys";

/** What the app holds from the conversation (src-tauri/src/code_reading.rs) goes with each call. */
const readBody = z.strictObject({
  tool: z.enum(CODE_CALLS),
  args: z.record(z.string(), z.unknown()).default({}),
  pins: z.record(z.string().max(200), z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)).default({}),
  seen: z.record(z.string().max(200), z.string().max(200)).default({}),
  local: z.array(z.number().int()).max(5_000).default([]),
});
const moreBody = z.strictObject({ ticket: ticketSchema, part: z.number().int().min(1).max(100_000) });
const leaveBody = z.strictObject({ ticket: ticketSchema });

/** An answer that took a while, given only if the key still opens: one revoked meanwhile gets nothing of it. */
const whileOpen = async (c: C, data: unknown): Promise<Response> => ((await agentKeyUser(c.req.header("authorization"))) ? answer(c, data) : badKey(c));

export function registerAgentCodeRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The repositories the user's agents may read here, each at which commit; `reason`: why not, when they can't. */
  app.get(`${AGENT_BASE}/code/sources`, (c) => asOwner(c, async (user) => answer(c, await sourcesOf(user))));

  /** One tool over the repositories it names, or all of them: its text, or a ticket when it takes long. */
  app.post(`${AGENT_BASE}/code/read`, (c) =>
    asOwner(c, async (user) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = readBody.safeParse(body);
      if (!p.success) return badInput(c, p.error);
      const gone = c.req.raw.signal;
      try {
        return await whileOpen(c, await readCode(user, p.data, gone));
      } catch (e) {
        // They left, and the runner was told: nobody reads this.
        if (gone.aborted) return c.body(null, 408);
        throw e;
      }
    }),
  );

  /** An answer that wasn't ready, or its next part, by its ticket. */
  app.post(`${AGENT_BASE}/code/more`, (c) =>
    asOwner(c, async (user) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = moreBody.safeParse(body);
      if (!p.success) return badInput(c, p.error);
      return await whileOpen(c, await moreCode(user, p.data));
    }),
  );

  /** They don't wait for it any more. */
  app.post(`${AGENT_BASE}/code/leave`, (c) =>
    asOwner(c, async (user) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = leaveBody.safeParse(body);
      if (!p.success) return badInput(c, p.error);
      await leaveCode(user, p.data);
      return answer(c, { ok: true });
    }),
  );
}
