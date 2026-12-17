// Ties between existing issues of one tracker and who watches one, written by an agent key as the
// user (docs/work/agent-mcp.md): a link of one of the tracker's link types added or removed, an
// issue's parent (an epic, a parent issue) set or cleared, someone added as a watcher or removed.
// Read freely with any key (the link types, the watchers); each write is checked when asked (the
// issues, the link, the person, found by name as the tracker's own picker finds them) and held for
// the user's approval in the app like a comment (api/agent/writeRequests.ts). Where the issue's
// tracker can't do it, the answer says so (status "unsupported"), never an error.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { issueKeyInput } from "../lib/inputs";
import type { User } from "@db/schema";
import { t } from "@contracts/i18n";
import { providerName } from "@contracts/providerNames";
import { askAgentWrite, type AgentTieAsk } from "./writeRequests";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, callerFor, type C } from "./http";

const connectionId = z.coerce.number().int().positive().optional();
const issueQuery = z.object({ key: issueKeyInput, connectionId });
const linkBody = z.object({
  key: issueKeyInput,
  connectionId,
  otherKey: issueKeyInput,
  type: z.string().trim().min(1).max(200),
  direction: z.enum(["outward", "inward"]).optional(),
});
const unlinkBody = z.object({ key: issueKeyInput, connectionId, otherKey: issueKeyInput, type: z.string().trim().min(1).max(200).optional() });
const parentBody = z.object({ key: issueKeyInput, connectionId, parent: issueKeyInput.nullable() });
const watcherBody = z.object({ key: issueKeyInput, connectionId, person: z.string().trim().min(1).max(100), action: z.enum(["add", "remove"]) });

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);
const no = (c: C, error: string) => answer(c, { error }, 400);

/** Who made the request, as the audit log keeps it (the key's id among it). */
const who = (c: C, user: User, keyId: number) => ({
  req: c.req.raw,
  remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress,
  user,
  agentKeyId: keyId,
});

type Write = AgentTieAsk["write"];
type Caller = ReturnType<typeof callerFor>;

/** The tracker can't do it: said as an answer, nothing asked of the user. */
const unsupported = (c: C, write: Write, key: string, tracker: string, what: string) =>
  answer(c, { status: "unsupported", write, issueKey: key, tracker: providerName(tracker), reason: t("server.agentTies.unsupported", { tracker: providerName(tracker), what }) });

/** The issue's title as issues.get answers it ("" when it says none). */
function titleOf(issue: unknown): string {
  const o = issue && typeof issue === "object" ? (issue as Record<string, unknown>) : {};
  const s = o.summary ?? o.title;
  return typeof s === "string" ? s.slice(0, 300) : "";
}

/** Another issue on the same connection, with its title; null when the tracker has no such issue. */
async function otherIssue(caller: Caller, key: string, connectionId: number): Promise<{ key: string; title: string } | null> {
  try {
    const i = await caller.issues.get({ key, connectionId });
    return i ? { key, title: titleOf(i) } : null;
  } catch (e) {
    if (e instanceof TRPCError && e.code === "NOT_FOUND") return null;
    throw e;
  }
}

/**
 * A person as a name, login or id finds them among `people`: the exact ones first, else those whose
 * name, login or id holds the words. `searched`: the tracker's people search already found them by
 * the words (it may match an e-mail it doesn't show), so every one is a candidate.
 */
function matching<P extends { remoteId: string; name: string; handle: string | null }>(people: P[], text: string, searched: boolean): P[] {
  const s = text.trim().toLowerCase();
  const fields = (p: P) => [p.remoteId, p.name, p.handle ?? ""].map((v) => v.toLowerCase());
  const exact = people.filter((p) => fields(p).some((v) => v === s));
  if (exact.length > 0) return exact;
  return searched ? people : people.filter((p) => fields(p).some((v) => v.includes(s)));
}

const named = (p: { name: string; handle: string | null; remoteId: string }) => `${p.name} (${p.handle ?? p.remoteId})`;

export function registerAgentTieRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The link types of the issue's tracker: each with its id, name and the words for each end. */
  app.get(`${AGENT_BASE}/issue/link-types`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = issueQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key: p.data.key, connectionId: p.data.connectionId });
      if (!support.links) return unsupported(c, "link", p.data.key, support.tracker, t("server.agentTies.whatLinks"));
      const { types } = await caller.issues.linkTypes({ key: p.data.key, connectionId: support.connectionId });
      return answer(c, { key: p.data.key, connectionId: support.connectionId, types, parent: support.parent });
    }),
  );

  /**
   * A link of a type between the issue and another of the same tracker, asked of the user. The type
   * by its id or name (direction says which end the issue is, outward by default), or by the words of
   * one end ("blocks", "is blocked by", in the tracker's language): those say the direction.
   */
  app.post(`${AGENT_BASE}/issue/link`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = linkBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, otherKey, type, direction } = p.data;
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key, connectionId: p.data.connectionId });
      if (!support.links) return unsupported(c, "link", key, support.tracker, t("server.agentTies.whatLinks"));
      const conn = support.connectionId;
      if (otherKey === key) return no(c, t("server.agentTies.sameIssue", { key }));
      const { types } = await caller.issues.linkTypes({ key, connectionId: conn });
      const s = type.toLowerCase();
      // By id or name (the direction as asked), else by the words of one end (which say it).
      const byId = types.find((x) => x.id === type || x.name.toLowerCase() === s);
      const outward = types.find((x) => x.outward.toLowerCase() === s);
      const inward = types.find((x) => x.inward.toLowerCase() === s);
      const chosen = byId ? { t: byId, d: direction ?? "outward" } : outward ? { t: outward, d: "outward" as const } : inward ? { t: inward, d: "inward" as const } : null;
      if (!chosen) return no(c, t("server.agentTies.noLinkType", { type, types: types.map((x) => `${x.name} [${x.id}]: "${x.outward}" / "${x.inward}"`).join("; ") }));
      const issue = await caller.issues.get({ key, connectionId: conn });
      const other = await otherIssue(caller, otherKey, conn);
      if (!other) return no(c, t("server.agentTies.otherNotFound", { key: otherKey }));
      const label = chosen.d === "outward" ? chosen.t.outward : chosen.t.inward;
      if (support.relations) {
        const now = await caller.issues.currentTies({ key, connectionId: conn });
        if (now.links.some((l) => l.typeId === chosen.t.id && l.otherKey === other.key && (l.direction === chosen.d || chosen.t.outward === chosen.t.inward))) {
          return no(c, t("server.agentTies.alreadyLinked", { key, label, other: other.key }));
        }
      }
      const ask: AgentTieAsk = { write: "link", issueKey: key, connectionId: conn, otherKey: other.key, otherTitle: other.title, typeId: chosen.t.id, typeName: chosen.t.name, direction: chosen.d, label };
      return answer(c, await askAgentWrite(who(c, user, keyId), ask, titleOf(issue)));
    }),
  );

  /** One of the issue's links to another issue removed, asked of the user (type, by id, name or words, when there are several). */
  app.post(`${AGENT_BASE}/issue/unlink`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = unlinkBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, otherKey, type } = p.data;
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key, connectionId: p.data.connectionId });
      if (!support.links || !support.relations) return unsupported(c, "unlink", key, support.tracker, t("server.agentTies.whatLinks"));
      const conn = support.connectionId;
      const now = await caller.issues.currentTies({ key, connectionId: conn });
      const s = type?.toLowerCase();
      const types = s ? (await caller.issues.linkTypes({ key, connectionId: conn })).types : [];
      const ofType = (l: (typeof now.links)[number]) => !s || l.label.toLowerCase() === s || types.some((x) => x.id === l.typeId && (x.id === type || x.name.toLowerCase() === s));
      const found = now.links.filter((l) => l.otherKey.toLowerCase() === otherKey.toLowerCase() && l.id !== null && ofType(l));
      if (found.length === 0) return no(c, t("server.agentTies.notLinked", { key, other: otherKey }));
      if (found.length > 1) return no(c, t("server.agentTies.severalLinks", { key, other: otherKey, links: found.map((l) => `"${l.label}" [${l.typeId}]`).join(", ") }));
      const link = found[0];
      const issue = await caller.issues.get({ key, connectionId: conn });
      const ask: AgentTieAsk = { write: "unlink", issueKey: key, connectionId: conn, otherKey: link.otherKey, otherTitle: link.otherTitle, linkId: link.id!, typeId: link.typeId, label: link.label };
      return answer(c, await askAgentWrite(who(c, user, keyId), ask, titleOf(issue)));
    }),
  );

  /** The issue's parent (an epic, a parent issue) set to another issue of its tracker, or cleared (null), asked of the user. */
  app.post(`${AGENT_BASE}/issue/parent`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = parentBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, parent } = p.data;
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key, connectionId: p.data.connectionId });
      if (!support.parent) return unsupported(c, "parent", key, support.tracker, t("server.agentTies.whatParent"));
      const conn = support.connectionId;
      if (parent === key) return no(c, t("server.agentTies.sameIssue", { key }));
      const issue = await caller.issues.get({ key, connectionId: conn });
      const target = parent === null ? null : await otherIssue(caller, parent, conn);
      if (parent !== null && !target) return no(c, t("server.agentTies.otherNotFound", { key: parent }));
      const from = support.relations ? (await caller.issues.currentTies({ key, connectionId: conn })).parent?.key ?? null : null;
      if (support.relations && from === (target?.key ?? null)) return no(c, target ? t("server.agentTies.alreadyParent", { key, parent: target.key }) : t("server.agentTies.noParent", { key }));
      const ask: AgentTieAsk = { write: "parent", issueKey: key, connectionId: conn, parent: target?.key ?? null, parentTitle: target?.title ?? "", from };
      return answer(c, await askAgentWrite(who(c, user, keyId), ask, titleOf(issue)));
    }),
  );

  /** Who watches the issue on its tracker. */
  app.get(`${AGENT_BASE}/issue/watchers`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = issueQuery.safeParse(c.req.query());
      if (!p.success) return bad(c, p.error);
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key: p.data.key, connectionId: p.data.connectionId });
      if (!support.watchersRead) return unsupported(c, "watcher", p.data.key, support.tracker, t("server.agentTies.whatWatchersList"));
      const w = await caller.issues.watchers({ key: p.data.key, connectionId: support.connectionId });
      return answer(c, { key: p.data.key, connectionId: support.connectionId, watchers: w.people, canChange: support.watchersWrite });
    }),
  );

  /**
   * Someone added as a watcher (found by name, login or e-mail as the tracker's own picker finds
   * them) or removed (one of its watchers), asked of the user. Several people matching: none is
   * picked, the answer names them.
   */
  app.post(`${AGENT_BASE}/issue/watcher`, (c) =>
    asOwner(c, "issues:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = watcherBody.safeParse(raw);
      if (!p.success) return bad(c, p.error);
      const { key, person, action } = p.data;
      const caller = callerFor(c, user, keyId);
      const support = await caller.issues.tieSupport({ key, connectionId: p.data.connectionId });
      if (!support.watchersWrite || (action === "add" && !support.findPeople) || (action === "remove" && !support.watchersRead)) {
        return unsupported(c, "watcher", key, support.tracker, t("server.agentTies.whatWatchers"));
      }
      const conn = support.connectionId;
      const now = support.watchersRead ? (await caller.issues.watchers({ key, connectionId: conn })).people : [];
      // Finding someone by name lists the tracker's people: the Board's People permission (viewOthersIssues).
      let candidates: Awaited<ReturnType<typeof caller.issues.watcherCandidates>> | null = null;
      if (action === "add") {
        try {
          candidates = await caller.issues.watcherCandidates({ key, connectionId: conn, text: person });
        } catch (e) {
          if (!(e instanceof TRPCError && e.code === "FORBIDDEN")) throw e;
        }
      }
      if (action === "add" && !candidates) return c.json({ error: t("server.agentTies.noPeopleSearch") }, 403, { "cache-control": "no-store" });
      const pool = candidates ? candidates.people : now;
      const found = matching(pool, person, action === "add");
      if (found.length === 0) return no(c, action === "add" ? t("server.agentTies.nobodyMatches", { person }) : t("server.agentTies.notWatching", { person, key }));
      if (found.length > 1) return no(c, t("server.agentTies.severalMatch", { person, people: found.slice(0, 10).map(named).join(", ") }));
      const chosen = found[0];
      const watching = now.some((w) => w.remoteId === chosen.remoteId);
      if (action === "add" && watching) return no(c, t("server.agentTies.alreadyWatches", { person: named(chosen), key }));
      const issue = await caller.issues.get({ key, connectionId: conn });
      const ask: AgentTieAsk = { write: "watcher", issueKey: key, connectionId: conn, action, person: { remoteId: chosen.remoteId, name: chosen.name, handle: chosen.handle } };
      return answer(c, await askAgentWrite(who(c, user, keyId), ask, titleOf(issue)));
    }),
  );
}
