// Issue work through the agent API (docs/work/issue-work.md, batch 2): an issue's plans and
// resolutions, a page of them across issues, and, with a key the user allowed to write
// (work:write), saving and changing them and importing them from a notes vault. Each route runs
// the `work` router's own procedure as the key's owner (api/agent/http.ts), so the same rules,
// visibility and audit apply; the events of a write name the key (via: agentKey). Session fields
// stay the author's only (api/work/view.ts).
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { WORK_KINDS, WORK_STATUSES } from "@contracts/work";
import { issueKeyInput } from "../lib/inputs";
import { answerQuestionInput, classifyInput, moveInput, saveAssessmentInput, saveResolutionInput, savePlanInput, setIssueInput, updateInput } from "../work/schema";
import { importInput } from "../work/import";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";
import { afterIssueChange } from "./timers";

const WORK = `${AGENT_BASE}/work`;

/** kinds=plan,assessment: which kinds to read (plans and resolutions when not said). */
const kindsQuery = z
  .string()
  .max(100)
  .transform((s) => s.split(",").map((k) => k.trim()).filter(Boolean))
  .pipe(z.array(z.enum(WORK_KINDS)).min(1))
  .optional();
const issueQuery = z.object({ issue: issueKeyInput, connectionId: z.coerce.number().int().positive().optional(), kinds: kindsQuery });
const listQuery = z.object({
  author: z.coerce.number().int().positive().optional(),
  status: z.enum(WORK_STATUSES).optional(),
  tag: z.string().max(40).optional(),
  cursor: z.string().max(100).optional(),
  kinds: kindsQuery,
  batch: z.string().trim().min(1).max(100).optional(),
});

const answersQuery = z.object({
  key: issueKeyInput.optional(),
  connection: z.coerce.number().int().positive().optional(),
  plan: z.uuid().optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  sinceMyLastPlan: z.enum(["0", "1", "true", "false"]).optional(),
});

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);

/**
 * A write: the key needs work:write (checked before the body is read); the body, with the path's
 * id (and question id) put in it, is checked against the procedure's own input (a sentence back when
 * it doesn't fit).
 */
function write<S extends z.ZodType>(c: C, schema: S, run: (caller: ReturnType<typeof callerFor>, input: z.output<S>, userId: number) => Promise<unknown>, o: { id?: boolean; questionId?: boolean; body?: boolean } = {}): Promise<Response> {
  return asOwner(c, "work:write", async (user, keyId) => {
    const body = o.body === false ? {} : await bodyOf(c);
    if (!body) return badBody(c);
    const path = { ...(o.id ? { id: c.req.param("id") ?? "" } : {}), ...(o.questionId ? { questionId: c.req.param("qid") ?? "" } : {}) };
    const p = schema.safeParse({ ...body, ...path });
    if (!p.success) return bad(c, p.error);
    return answer(c, await run(callerFor(c, user, keyId), p.data, user.id));
  });
}


export function registerAgentWorkRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** An issue's work the key's owner sees: what the team knows of it, its plans and resolutions, where it stands. */
  app.get(WORK, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = issueQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      return answer(c, await callerFor(c, user, keyId).work.issue({ issueKey: p.data.issue, connectionId: p.data.connectionId, ...(p.data.kinds ? { kinds: p.data.kinds } : {}) }));
    }),
  );

  /** A page of plans and resolutions across issues (without plan text), newest change first. */
  app.get(`${WORK}/list`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = listQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const { author, ...rest } = p.data;
      return answer(c, await callerFor(c, user, keyId).work.list({ ...rest, authorId: author }));
    }),
  );

  /**
   * The answers to the questions of an issue's plans (key, connection) or of one plan (plan), for an
   * agent picking a plan up again; since (ISO) or sinceMyLastPlan=1 keep only the answers given after.
   */
  app.get(`${WORK}/answers`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = answersQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const { key, connection, plan, since, sinceMyLastPlan } = p.data;
      const input = { issueKey: key, connectionId: connection, planId: plan, since, sinceMyLastPlan: sinceMyLastPlan === "1" || sinceMyLastPlan === "true" };
      return answer(c, await callerFor(c, user, keyId).work.answers(input));
    }),
  );

  app.post(`${WORK}/plan`, (c) => write(c, savePlanInput, (caller, input) => caller.work.savePlan(input)));
  app.post(`${WORK}/assessment`, (c) => write(c, saveAssessmentInput, (caller, input) => caller.work.saveAssessment(input)));
  app.post(`${WORK}/resolution`, (c) =>
    write(c, saveResolutionInput, async (caller, input, userId) => {
      const out = await caller.work.saveResolution(input);
      // A resolution with commits may be what an agent timer's auto-stop waited for (api/agent/timers.ts).
      await afterIssueChange(userId, input.connectionId, input.issueKey);
      return out;
    }),
  );
  app.put(`${WORK}/issue`, (c) => write(c, setIssueInput, (caller, input) => caller.work.setIssue(input)));
  app.post(`${WORK}/import`, (c) => write(c, importInput, (caller, input) => caller.work.import(input)));
  app.post(`${WORK}/:id/classify`, (c) => write(c, classifyInput, (caller, input) => caller.work.classify(input), { id: true }));
  app.post(`${WORK}/:id/move`, (c) => write(c, moveInput, (caller, input) => caller.work.move(input), { id: true }));
  app.post(`${WORK}/:id/questions/:qid/answer`, (c) => write(c, answerQuestionInput, (caller, input) => caller.work.answerQuestion(input), { id: true, questionId: true }));
  app.patch(`${WORK}/:id`, (c) => write(c, updateInput, (caller, input) => caller.work.update(input), { id: true }));
  app.delete(`${WORK}/:id`, (c) => write(c, z.object({ id: z.uuid() }), (caller, input) => caller.work.remove(input), { id: true, body: false }));
}
