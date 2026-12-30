// The code an agent reads through its user's key (docs/work/reference-code.md): which repositories the
// server keeps for them, and one read-only tool over one of them (api/code/read.ts decides, at each
// call). Reading needs no scope of its own: the key reads as its owner may, and an administrator opened
// each repository to their role or team.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { collectCode, readCode, sourcesOf } from "../code/read";
import { REPO_TOOLS, ticketSchema } from "../code/tools";
import { AGENT_BASE, agentWho, answer, asOwner, badBody, badInput, bodyOf } from "./http";

const callBody = z.strictObject({ repository: z.string().max(200).optional(), commit: z.string().max(64).optional(), part: z.number().int().min(1).max(100_000).optional(), tool: z.enum(REPO_TOOLS), args: z.record(z.string(), z.unknown()).default({}) });
const collectBody = z.strictObject({ repository: z.string().min(1).max(200), ticket: ticketSchema });

export function registerAgentCodeRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The repositories the user's agents may read here, each at which commit; `on` false: they turned it off. */
  app.get(`${AGENT_BASE}/code/sources`, (c) => asOwner(c, async (user) => answer(c, await sourcesOf(user))));

  /** One tool over a repository's copy: its text and the commit it was read at, or a ticket when it takes long. */
  app.post(`${AGENT_BASE}/code/call`, (c) =>
    asOwner(c, async (user, keyId) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = callBody.safeParse(body);
      if (!p.success) return badInput(c, p.error);
      return answer(c, await readCode(user, p.data, agentWho(c, user, keyId)));
    }),
  );

  /** The answer a ticket stands for, once it is ready; still pending, asked again later. */
  app.post(`${AGENT_BASE}/code/collect`, (c) =>
    asOwner(c, async (user, keyId) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = collectBody.safeParse(body);
      if (!p.success) return badInput(c, p.error);
      return answer(c, await collectCode(user, p.data, agentWho(c, user, keyId)));
    }),
  );
}
