// What an agent key writes on the tracker itself, as the user (docs/work/agent-mcp.md): a comment
// on an issue, and a move to another status by one of its transitions; and, for any key, the
// transitions an issue offers now. Writing needs the scope issues:write, a separate choice from
// writing issue work (work:write), made in the app's dialog when the user links the server. Each
// route runs the app's own procedure as the key's owner (the composer's comment, the Board's move),
// so the same checks and tracker errors apply, and records an event naming the key: never the
// comment's text.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { issueKeyInput } from "../lib/inputs";
import { record } from "../lib/audit";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";

const connectionId = z.coerce.number().int().positive().optional();
const transitionsQuery = z.object({ key: issueKeyInput, connectionId });
const commentBody = z.object({ key: issueKeyInput, connectionId, text: z.string() });
const transitionBody = z
  .object({
    key: issueKeyInput,
    connectionId,
    toStatus: z.string().trim().min(1).max(200).optional(),
    transitionId: z.string().min(1).max(64).optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((b) => Boolean(b.toStatus) !== Boolean(b.transitionId), { message: "give toStatus or transitionId (one of them)" });

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);

/** Who made the request, as the audit log keeps it (the key's id among it). */
const who = (c: C, user: Parameters<typeof record>[0]["user"], keyId: number) => ({
  req: c.req.raw,
  remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress,
  user,
  agentKeyId: keyId,
});

export function registerAgentIssueWriteRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The transitions the issue offers from its status now, with the fields each asks for. */
  app.get(`${AGENT_BASE}/issue/transitions`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = transitionsQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      return answer(c, { key: p.data.key, transitions: await callerFor(c, user, keyId).issues.transitions({ key: p.data.key, connectionId: p.data.connectionId }) });
    }),
  );

  /** A comment on the issue, written on its tracker as the user (Markdown, converted for it). */
  app.post(`${AGENT_BASE}/issue/comment`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = commentBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, text } = p.data;
      const added = await callerFor(c, user, keyId).issues.addComment({ key, text, connectionId: p.data.connectionId });
      await record(who(c, user, keyId), "agentIssues.comment", {
        target: { type: "issue", id: key, ownerUserId: user.id },
        after: { issueKey: key, connectionId: p.data.connectionId ?? null, commentId: added.id },
      });
      return answer(c, { key, commentId: added.id });
    }),
  );

  /** The issue moved on by a transition (its id, or the status it reaches), with the fields it asks for. */
  app.post(`${AGENT_BASE}/issue/transition`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = transitionBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, toStatus, transitionId, fields } = p.data;
      const moved = await callerFor(c, user, keyId).issues.transition({
        key,
        connectionId: p.data.connectionId,
        ...(toStatus ? { toStatus } : {}),
        ...(transitionId ? { transitionId } : {}),
        ...(fields ? { fields: fields as never } : {}),
      });
      await record(who(c, user, keyId), "agentIssues.transition", {
        target: { type: "issue", id: key, ownerUserId: user.id },
        after: { issueKey: key, connectionId: p.data.connectionId ?? null, transitionId: transitionId ?? null, toStatus: toStatus ?? null, to: moved.to },
      });
      return answer(c, moved);
    }),
  );
}
