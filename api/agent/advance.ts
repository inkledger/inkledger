// Moving an issue on by a situation (contracts/statusPolicies.ts): GET issue/advance says which
// transition the user's and their teams' rules pick for it (any key, nothing written); POST asks
// for that move (scope issues:write), held like any tracker write until the user approves it in
// the app (api/agent/writeRequests.ts). Never on its own: only when an agent asks.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import type { User } from "@db/schema";
import { SITUATIONS, resolveAdvance, type Advance, type Situation } from "@contracts/statusPolicies";
import { issueKeyInput } from "../lib/inputs";
import { issueConnection } from "../providers/connections";
import { rulesFor } from "../status/policies";
import { askAgentWrite } from "./writeRequests";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";

const connectionId = z.coerce.number().int().positive().optional();
const query = z.object({ key: issueKeyInput, connectionId, situation: z.enum(SITUATIONS) });
const advanceBody = query.extend({ comment: z.string().trim().min(1).max(10_000).optional() });

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Where the issue is, the rules that apply and the transition they pick, as the agent reads it. */
async function preview(c: C, user: User, keyId: number, key: string, conn: number | undefined, situation: Situation) {
  const caller = callerFor(c, user, keyId);
  const issue = (await caller.issues.get({ key, connectionId: conn })) as unknown as Record<string, unknown>;
  const connection = await issueConnection(user.id, key, conn);
  const rules = await rulesFor(user.id, connection);
  const offered = await caller.issues.transitions({ key, connectionId: conn });
  const projectKey = str(issue.projectKey) || null;
  const current = { statusId: str(issue.statusId) || null, name: str(issue.status), category: str(issue.category) };
  const target = (a: Advance) => ("rule" in a ? offered.find((o) => o.toStatusId === a.rule.targetStatusId)?.toCategory : undefined);
  const first = resolveAdvance({ rules, situation, projectKey, current, offered });
  const advance = first.kind === "backward" || first.kind === "move" ? resolveAdvance({ rules, situation, projectKey, current, offered, targetCategory: target(first) }) : first;
  return { key, connectionId: connection.id, situation, projectKey, current, advance, title: str(issue.summary) };
}

/** What a result other than "move" means, in a sentence the agent passes on. */
function why(a: Advance, situation: string): string {
  switch (a.kind) {
    case "noRule":
      return `No rule says which status "${situation}" means on this tracker: set one in the inkledger app (Settings › Status advance).`;
    case "conflict":
      return `Your teams' rules disagree on "${situation}" (${a.rules.map((r) => `${r.teamName ?? "team"}: ${r.targetStatusName}`).join(", ")}): set your own in Settings › Status advance, or move it with transition_issue.`;
    case "already":
      return `Already in "${a.rule.targetStatusName}": nothing to do.`;
    case "backward":
      return `"${a.rule.targetStatusName}" is a step back from where the issue is, and the rule doesn't allow going back: move it with transition_issue if the user wants it.`;
    case "noTransition":
      return `No transition reaches "${a.rule.targetStatusName}" from here: list_transitions says which there are.`;
    case "needsFields":
      return `The transition to "${a.rule.targetStatusName}" asks for fields: use transition_issue with them.`;
    case "choose":
      return `More than one transition reaches "${a.rule.targetStatusName}" (${a.transitions.map((x) => `${x.id} ${x.name}`).join(", ")}): pick one with transition_issue.`;
    case "move":
      return "";
  }
}

export function registerAgentAdvanceRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** Which transition the rules pick for a situation, and why not when none: nothing is written. */
  app.get(`${AGENT_BASE}/issue/advance`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = query.safeParse(c.req.query());
      if (!p.success) return answer(c, { error: p.error.issues[0]?.message ?? "bad request" }, 400);
      const r = await preview(c, user, keyId, p.data.key, p.data.connectionId, p.data.situation);
      return answer(c, { ...r, ...(r.advance.kind === "move" ? {} : { why: why(r.advance, r.situation) }) });
    }),
  );

  /** The move the rules pick, asked of the user (with a comment after it, if given). */
  app.post(`${AGENT_BASE}/issue/advance`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = advanceBody.safeParse(raw);
      if (!p.success) return answer(c, { error: p.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);
      const { key, situation, comment } = p.data;
      const r = await preview(c, user, keyId, key, p.data.connectionId, situation);
      if (r.advance.kind !== "move") return c.json({ error: why(r.advance, situation), advance: r.advance }, 409, { "cache-control": "no-store" });
      const tr = r.advance.transition;
      const who = { req: c.req.raw, remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress, user, agentKeyId: keyId };
      return answer(
        c,
        await askAgentWrite(
          who,
          { write: "transition", issueKey: key, ...(p.data.connectionId ? { connectionId: p.data.connectionId } : {}), transitionId: tr.id, transitionName: tr.name, toStatus: tr.toStatus, situation, ...(comment ? { comment } : {}) },
          r.title,
        ),
      );
    }),
  );
}

