// The checks a new issue asked by an agent passes (api/agent/issueCreate.ts), when it is asked and
// again when the user changes its project, type or classification in the approval dialog
// (decisions.approveAgentWrite): the connection can create, the project is one of its own, the
// type one it offers (a task when none is given and it asks for one), the fields that type
// requires, and its classification (labels, components, priority, parent) the create screen's.
// Names or ids are taken (Jira Server names its priorities in its own language); what is held is
// ids, with the names the dialog shows.
import { z } from "zod";
import type { User } from "@db/schema";
import { t } from "@contracts/i18n";
import { providerName } from "@contracts/providerNames";
import type { appRouter } from "../router";
import { liveConnections } from "../queries/liveConnections";
import { assertFields } from "../providers/core/fields";
import { fieldValueInput, fieldValues } from "../routers/issues";
import type { AgentCreateAsk } from "./writeRequests";

export const createInput = z.object({
  connectionId: z.number().int().positive(),
  project: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(100).optional(),
  summary: z.string().trim().min(1).max(500),
  // The approval dialog's edit of it is a comment's (at most 10,000 characters): the same here.
  description: z.string().max(10_000).optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  components: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  priority: z.string().trim().min(1).max(100).optional(),
  parent: z.string().trim().min(1).max(100).optional(),
  fields: z.record(z.string().max(200), fieldValueInput).refine((f) => JSON.stringify(f).length <= 8_000, "fields too large").optional(),
  assignToMe: z.boolean().optional(),
});
export type CreateInput = z.infer<typeof createInput>;

/** What the user changed in the approval dialog: where and how it is classified ("" or [] clears one). */
export const createChange = z.object({
  project: z.string().trim().min(1).max(200).optional(),
  type: z.string().trim().min(1).max(100).optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  components: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  priority: z.string().trim().max(100).optional(),
  parent: z.string().trim().max(100).optional(),
  fields: createInput.shape.fields,
});
export type CreateChange = z.infer<typeof createChange>;

type Caller = ReturnType<typeof appRouter.createCaller>;
type Target = Awaited<ReturnType<Caller["issues"]["createTargets"]>>[number];
type TypeOption = Awaited<ReturnType<Caller["issues"]["createTypes"]>>[number];
type Option = { id: string; name: string };

/** A connection's project by its key or name, as the tracker spells it. */
export const projectOf = (target: Target, wanted: string) => {
  const w = wanted.toLowerCase();
  return target.containers.find((k) => k.key.toLowerCase() === w) ?? target.containers.find((k) => k.name.toLowerCase() === w) ?? null;
};

/** The type asked for (its id or name), or the one the tracker would take: a task, else the first (as the Jira adapter does). */
export const typeOf = (types: TypeOption[], wanted: string | undefined) => {
  if (wanted) {
    const w = wanted.toLowerCase();
    return types.find((ty) => ty.id === wanted) ?? types.find((ty) => ty.name.toLowerCase() === w) ?? null;
  }
  return types.find((ty) => /^(task|attività)$/i.test(ty.name)) ?? types[0] ?? null;
};

/** An option by its id or its name (any case). */
const optionOf = (options: Option[], wanted: string) => options.find((o) => o.id === wanted) ?? options.find((o) => o.name.toLowerCase() === wanted.toLowerCase()) ?? null;

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** The request as it will be held, or why not (a sentence for the agent or the dialog). */
export async function checkCreate(caller: Caller, user: User, input: CreateInput): Promise<{ ok: true; ask: AgentCreateAsk } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error });
  const { connectionId, summary, description, assignToMe } = input;
  const target = (await caller.issues.createTargets()).find((x) => x.connectionId === connectionId);
  if (!target) {
    const conn = (await liveConnections(user.id)).find((k) => k.id === connectionId);
    return no(conn ? t("server.issues.cannotManage", { provider: providerName(conn.type) }) : t("server.connections.notFound"));
  }
  const container = projectOf(target, input.project);
  if (!container) return no(t("server.agentWrites.noProject", { project: input.project, tracker: target.label }));
  let type: TypeOption | null = null;
  if (target.types) {
    const types = await caller.issues.createTypes({ connectionId, container: container.key });
    type = typeOf(types, input.type);
    if (!type) return no(t("server.agentWrites.noType", { type: input.type ?? "", types: types.map((ty) => ty.name).join(", ") }));
  }
  const fields = input.fields ?? {};
  if (type) {
    const asked = await caller.issues.createFields({ connectionId, container: container.key, type: type.id });
    const missing = asked.filter((r) => r.required && !(r.id in fields));
    if (missing.length > 0) return no(t("server.agentWrites.createNeedsFields", { fields: missing.map((r) => `${r.name} (${r.id})`).join(", ") }));
    assertFields(summary, asked, fieldValues(fields));
  } else if (Object.keys(fields).length > 0) {
    return no(t("server.agentWrites.noFields"));
  }
  // The classification, against the create screen.
  const wants = (input.labels?.length ?? 0) + (input.components?.length ?? 0) + (input.priority ? 1 : 0) + (input.parent ? 1 : 0) > 0;
  const extras = wants ? await caller.issues.createExtras({ connectionId, container: container.key, ...(type ? { type: type.id } : {}) }) : [];
  const extra = (role: "labels" | "components" | "priority" | "parent") => extras.find((e) => e.role === role) ?? null;
  const lacks = (what: string) => no(t("server.agentWrites.noClassification", { what, tracker: target.label, project: container.key }));
  const options = (e: { type: string } & Partial<{ options: Option[] }>) => e.options ?? [];
  const labels = input.labels?.length ? [...new Set(input.labels)] : undefined;
  if (labels && !extra("labels")) return lacks("labels");
  let components: Option[] | undefined;
  if (input.components?.length) {
    const e = extra("components");
    if (!e) return lacks("components");
    const found = input.components.map((c) => optionOf(options(e), c));
    const unknown = input.components.filter((_, i) => !found[i]);
    if (unknown.length > 0) return no(t("server.agentWrites.noOption", { what: e.name, values: unknown.join(", "), options: options(e).map((o) => o.name).join(", ") }));
    components = found.flatMap((o) => (o ? [o] : []));
  }
  let priority: Option | undefined;
  if (input.priority) {
    const e = extra("priority");
    if (!e) return lacks("priority");
    const found = optionOf(options(e), input.priority);
    if (!found) return no(t("server.agentWrites.noOption", { what: e.name, values: input.priority, options: options(e).map((o) => o.name).join(", ") }));
    priority = found;
  }
  if (input.parent) {
    if (!extra("parent")) return lacks("parent");
    if (!ISSUE_KEY.test(input.parent)) return no(t("server.agentWrites.badParent", { parent: input.parent }));
  }
  const ids = {
    ...(components ? { components: extra("components")!.id } : {}),
    ...(priority ? { priority: extra("priority")!.id } : {}),
    ...(input.parent ? { parent: extra("parent")!.id } : {}),
  };
  return {
    ok: true,
    ask: {
      write: "create",
      issueKey: "",
      connectionId,
      project: container.key,
      projectName: container.name,
      trackerLabel: target.label,
      ...(type ? { type: type.id, typeName: type.name } : {}),
      summary,
      description: description?.trim() ? description : "",
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(labels ? { labels } : {}),
      ...(components ? { components } : {}),
      ...(priority ? { priority } : {}),
      ...(input.parent ? { parent: input.parent.toUpperCase() } : {}),
      ...(Object.keys(ids).length > 0 ? { extraIds: ids } : {}),
      assignToMe: assignToMe ?? true,
    },
  };
}
