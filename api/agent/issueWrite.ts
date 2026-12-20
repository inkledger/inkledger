// What an agent key writes on the tracker itself, as the user (docs/work/agent-mcp.md): a comment
// on an issue, and a move to another status by one of its transitions; and, for any key, the
// transitions an issue offers now. Writing needs the scope issues:write, a separate choice from
// writing issue work (work:write), made in the app's dialog when the user links the server. A write
// is never done at once: it is checked (the issue, the text, the transition) and held as a request
// the user approves or rejects in the app (api/agent/writeRequests.ts); the agent reads how it ended
// from GET issue/write/:id. Approved, it runs the app's own procedure (the composer's comment, the
// Board's move) and records an event naming the key: never the comment's text.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { issueKeyInput } from "../lib/inputs";
import type { User } from "@db/schema";
import { askAgentWrite, agentWriteStatus } from "./writeRequests";
import { t } from "@contracts/i18n";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";

const connectionId = z.coerce.number().int().positive().optional();
const transitionsQuery = z.object({ key: issueKeyInput, connectionId });
const commentBody = z.object({ key: issueKeyInput, connectionId, text: z.string().trim().min(1).max(10_000) });
const transitionBody = z
  .object({
    key: issueKeyInput,
    connectionId,
    toStatus: z.string().trim().min(1).max(200).optional(),
    transitionId: z.string().min(1).max(64).optional(),
    fields: z.record(z.string(), z.unknown()).refine((f) => JSON.stringify(f).length <= 8_000, "fields too large").optional(),
  })
  .refine((b) => Boolean(b.toStatus) !== Boolean(b.transitionId), { message: "give toStatus or transitionId (one of them)" });

const versionsQuery = z.object({ key: issueKeyInput, connectionId });
const versionBody = z.object({ key: issueKeyInput, connectionId, name: z.string().trim().min(1).max(255) });
/** A version's name as it is compared: trimmed, any case. */
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);

/** Who made the request, as the audit log keeps it (the key's id among it). */
const who = (c: C, user: User, keyId: number) => ({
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

  /**
   * A comment on the issue, asked of the user: held until they approve it in the app. The issue
   * must be one the user reaches (404 otherwise), the text a comment's (1 to 10,000 characters).
   */
  app.post(`${AGENT_BASE}/issue/comment`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = commentBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, text, connectionId: conn } = p.data;
      const issue = await callerFor(c, user, keyId).issues.get({ key, connectionId: conn });
      return answer(c, await askAgentWrite(who(c, user, keyId), { write: "comment", issueKey: key, ...(conn ? { connectionId: conn } : {}), text }, titleOf(issue)));
    }),
  );

  /**
   * The issue moved on by a transition (its id, or the status it reaches), asked of the user: the
   * transition must be one the issue offers now, and doable with the fields given (400 otherwise).
   */
  app.post(`${AGENT_BASE}/issue/transition`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = transitionBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, toStatus, transitionId, fields, connectionId: conn } = p.data;
      const caller = callerFor(c, user, keyId);
      const issue = await caller.issues.get({ key, connectionId: conn });
      const offered = await caller.issues.transitions({ key, connectionId: conn });
      const wanted = toStatus?.toLowerCase();
      const target = offered.find((tr) => (transitionId ? tr.id === transitionId : tr.toStatus.toLowerCase() === wanted || tr.name.toLowerCase() === wanted));
      if (!target) return answer(c, { error: t("server.issues.noTransition", { status: toStatus ?? transitionId ?? "", key }) }, 400);
      const missing = target.requirements.filter((r) => r.required && !(fields && r.id in fields));
      if (!target.executable && missing.length > 0) {
        return answer(c, { error: t("server.agentWrites.needsFields", { fields: missing.map((r) => `${r.name} (${r.id})`).join(", ") }) }, 400);
      }
      return answer(
        c,
        await askAgentWrite(
          who(c, user, keyId),
          { write: "transition", issueKey: key, ...(conn ? { connectionId: conn } : {}), transitionId: target.id, transitionName: target.name, toStatus: target.toStatus, ...(fields ? { fields, fieldNames: Object.fromEntries(target.requirements.filter((r) => r.id in fields).map((r) => [r.id, r.name])) } : {}) },
          titleOf(issue),
        ),
      );
    }),
  );

  /** The issue's release versions (Fix versions) and its project's, to pick a name from. Any key of the user. */
  app.get(`${AGENT_BASE}/issue/versions`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = versionsQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const v = await callerFor(c, user, keyId).issues.versions({ key: p.data.key, connectionId: p.data.connectionId });
      return answer(c, { key: p.data.key, ...v });
    }),
  );

  /**
   * A release version (Fix version) added to the issue, asked of the user: created in its project when it has none
   * of that name. Checked first, without a card: one already on the issue is done at once (nothing written); the
   * field not changeable on the issue, or an archived version of that name, is a 400.
   */
  app.post(`${AGENT_BASE}/issue/version`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = versionBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, name, connectionId: conn } = p.data;
      const caller = callerFor(c, user, keyId);
      const issue = await caller.issues.get({ key, connectionId: conn });
      const v = await caller.issues.versions({ key, connectionId: conn });
      const set = v.onIssue.find((x) => sameName(x.name, name));
      if (set) return answer(c, { requestId: "", status: "done", issueKey: key, write: "version", result: { alreadySet: true, versionId: set.id, version: set.name, created: false } });
      if (!v.editable) return answer(c, { error: t("server.issues.versionNotEditable", { key }) }, 400);
      if (v.archived.some((n) => sameName(n, name))) return answer(c, { error: t("server.issues.versionArchived", { name, key }) }, 400);
      return answer(c, await askAgentWrite(who(c, user, keyId), { write: "version", issueKey: key, ...(conn ? { connectionId: conn } : {}), name }, titleOf(issue)));
    }),
  );

  /** How a write asked before ended: pending, done (with its result), rejected, expired… Any key of the user. */
  app.get(`${AGENT_BASE}/issue/write/:id`, (c) =>
    asOwner(c, async (user) => {
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return answer(c, { error: t("server.agentWrites.notFound") }, 400);
      const s = await agentWriteStatus(user.id, id.data);
      return s ? answer(c, s) : c.json({ error: t("server.agentWrites.notFound") }, 404, { "cache-control": "no-store" });
    }),
  );
}

/** The issue's title, from what issues.get answers (a catalogue row or a live one). */
function titleOf(issue: unknown): string {
  const o = issue && typeof issue === "object" ? (issue as Record<string, unknown>) : {};
  const s = o.summary ?? o.title;
  return typeof s === "string" ? s.slice(0, 300) : "";
}
