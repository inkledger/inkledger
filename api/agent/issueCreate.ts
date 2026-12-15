// An issue an agent key creates on a tracker, as the user (docs/work/agent-mcp.md): the use case is
// work asked for before any issue existed (an analyst's request), done first, then opened from what
// the session asked so its time, plans and resolutions have a home. Like a comment, it needs the
// scope issues:write and is never done at once: checked when asked (api/agent/createCheck.ts: the
// tracker can create, the project is one of its own, the type, the fields it requires, its labels,
// components, priority and parent) and held as a request the user approves or rejects in the app,
// where they may change all of it first (api/agent/writeRequests.ts). Approved, it runs the app's own procedure (the New issue dialog's
// issues.createIn); the agent reads the new key and its link from GET issue/write/:id.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import type { User } from "@db/schema";
import { t } from "@contracts/i18n";
import { providerName } from "@contracts/providerNames";
import { liveConnections } from "../queries/liveConnections";
import { boundTracker } from "../sync/engine";
import { checkCreate, createInput, projectOf, typeOf } from "./createCheck";
import { askAgentWrite } from "./writeRequests";
import { placementFor } from "./placement";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";

const targetsQuery = z.object({
  connectionId: z.coerce.number().int().positive().optional(),
  project: z.string().trim().min(1).max(200).optional(),
  type: z.string().trim().min(1).max(100).optional(),
});

const placementBody = z.object({
  summary: z.string().trim().min(1).max(500),
  description: z.string().max(10_000).optional(),
  hint: z.string().trim().max(200).optional(),
  repo: z.string().trim().max(500).optional(),
  connectionId: z.number().int().positive().optional(),
});

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);
const refuse = (c: C, error: string) => answer(c, { error }, 400);

/** Who made the request, as the audit log keeps it (the key's id among it). */
const who = (c: C, user: User, keyId: number) => ({
  req: c.req.raw,
  remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress,
  user,
  agentKeyId: keyId,
});

export function registerAgentIssueCreateRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /**
   * Where the user can create an issue: each tracker connection that can, with its projects (the
   * ones they have issues in first) and whether it asks for a type; the ones that can't, with why.
   * With a connection and a project, the types it offers too; with a type, the fields it asks for.
   */
  app.get(`${AGENT_BASE}/issue/create-targets`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = targetsQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const { connectionId, project, type } = p.data;
      const caller = callerFor(c, user, keyId);
      const able = (await caller.issues.createTargets()).filter((x) => !connectionId || x.connectionId === connectionId);
      const trackers = able.map((x) => ({ connectionId: x.connectionId, tracker: x.name, label: x.label, asksType: x.types, projects: x.containers }));
      const cannot = (await liveConnections(user.id))
        .filter((k) => (!connectionId || k.id === connectionId) && !able.some((x) => x.connectionId === k.id) && boundTracker(k))
        .map((k) => ({ connectionId: k.id, tracker: providerName(k.type), label: k.label || k.displayName || providerName(k.type), why: t("server.issues.cannotManage", { provider: providerName(k.type) }) }));
      const one = connectionId && project ? able[0] : undefined;
      if (!one || !project) return answer(c, { trackers, cannot });
      const container = projectOf(one, project);
      if (!container) return refuse(c, t("server.agentWrites.noProject", { project, tracker: one.label }));
      if (!one.types) return answer(c, { trackers, cannot, project: container.key, types: [], classify: await caller.issues.createExtras({ connectionId: one.connectionId, container: container.key }) });
      const types = await caller.issues.createTypes({ connectionId: one.connectionId, container: container.key });
      const chosen = type ? typeOf(types, type) : null;
      if (type && !chosen) return refuse(c, t("server.agentWrites.noType", { type, types: types.map((ty) => ty.name).join(", ") }));
      const fields = chosen ? await caller.issues.createFields({ connectionId: one.connectionId, container: container.key, type: chosen.id }) : undefined;
      const classify = chosen ? await caller.issues.createExtras({ connectionId: one.connectionId, container: container.key, type: chosen.id }) : undefined;
      return answer(c, { trackers, cannot, project: container.key, types, ...(chosen ? { type: chosen, fields, classify } : {}) });
    }),
  );

  /**
   * Where a new issue should go and how to classify it, ranked from the user's own data (placement.ts):
   * nothing is written, any key reads it. A body (the description may be long), not a query.
   */
  app.post(`${AGENT_BASE}/issue/placement`, (c) =>
    asOwner(c, async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = placementBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      return answer(c, await placementFor(callerFor(c, user, keyId), user, p.data));
    }),
  );

  /**
   * A new issue, asked of the user: held until they approve it in the app. Checked first
   * (createCheck.ts): the connection, project, type, required fields and classification (400 otherwise).
   */
  app.post(`${AGENT_BASE}/issue/create`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = createInput.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const checked = await checkCreate(callerFor(c, user, keyId), user, p.data);
      if (!checked.ok) return refuse(c, checked.error);
      return answer(c, await askAgentWrite(who(c, user, keyId), checked.ask, checked.ask.summary));
    }),
  );
}
