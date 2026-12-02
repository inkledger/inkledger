// The Board's People filter (oversight, viewOthersIssues): who there is on each of the viewer's
// connections, and the issues assigned to the people picked, open and closed, read live with the
// viewer's own connection (api/issues/oversight.ts), never written into the catalogue. Every read of
// someone's issues is in the audit log, once per person and session. A connection that fails is said
// on its own and never holds up the others.
import { z } from "zod";
import { and, eq, ne, sql } from "drizzle-orm";
import { issues, type Connection } from "@db/schema";
import { t } from "@contracts/i18n";
import { providerName } from "@contracts/providerNames";
import { createRouter, permProcedure } from "../middleware";
import { recordRead } from "../lib/audit";
import { getDb } from "../queries/connection";
import { ownConnection } from "../providers/connections";
import { ProviderError } from "../providers/core/errors";
import { providerTrpcError } from "../providers/trpc";
import { boundTracker } from "../sync/engine";
import { issuesOfPerson, searchPeople } from "../issues/oversight";
import type { Assignee, RemoteIssue } from "../providers/types";
import { onLiveConnection } from "../queries/liveConnections";

const oversee = permProcedure("viewOthersIssues");

const labelOf = (c: Connection) => c.label || c.displayName || providerName(c.type);

/** A tracker's refusal in its words, no answer in the user's, any other fault in general words (its details in the log). */
function failure(e: unknown): string {
  if (!(e instanceof ProviderError)) console.error(e);
  return e instanceof ProviderError ? providerTrpcError(e).message : t("server.internal.error");
}

/** The people picked: a connection of the viewer's and a person on it by their id there, or nobody (null). */
const whoInput = z.object({ connectionId: z.number().int().positive(), remoteId: z.string().min(1).max(200).nullable() });

/** Reads of someone's issues already in the audit log, by session: one event per person per session. */
const told = new Set<string>();

/** An issue of someone else as the Board draws it (no catalogue row: no timer, favourite or note). */
function cardOf(conn: Connection, i: RemoteIssue, picked: (string | null)[]) {
  const assignee = i.assignees[0] ?? null;
  return {
    connectionId: conn.id,
    remoteId: i.remoteId,
    key: i.key,
    summary: i.title,
    status: i.status.name,
    category: i.status.category,
    projectKey: i.container.key,
    issueType: i.type.name,
    priority: i.priority?.name ?? "",
    priorityRank: i.priority?.rank ?? null,
    dueDate: i.due == null ? null : String(i.due),
    assignee: assignee ? { remoteId: assignee.remoteId, name: assignee.name, avatarUrl: assignee.avatarUrl ?? null } : null,
    url: i.url,
    // Plain epoch ms on the wire (an Instant's brand is the server's own).
    updatedAt: i.updatedAt == null ? null : Number(i.updatedAt),
    createdAt: i.createdAt == null ? null : Number(i.createdAt),
    statusChangedAt: i.statusChangedAt == null ? null : Number(i.statusChangedAt),
    /** Assigned to the viewer's own account there (a person picked may share an issue with them) */
    isMine: conn.remoteAccountId !== "" && i.assignees.some((a) => a.remoteId === conn.remoteAccountId),
    /** Which of the people picked it came for (null: nobody's) */
    picked,
  };
}
export type OversightCard = ReturnType<typeof cardOf>;

export const peopleRouter = createRouter({
  /**
   * The issues of the people picked, grouped by connection: each person's count and total (cut at
   * the cap is said), each connection's failure on its own. `fresh`: read again now (refresh).
   */
  issues: oversee
    .input(z.object({ who: z.array(whoInput).min(1).max(40), fresh: z.boolean().default(false) }))
    .query(async ({ ctx, input }) => {
      // Only the viewer's own connections: someone else's is refused before any call.
      const ids = [...new Set(input.who.map((w) => w.connectionId))];
      const conns = await Promise.all(ids.map((id) => ownConnection(ctx.user.id, id)));
      const groups = await Promise.all(
        conns.map(async (conn) => {
          const wanted = [...new Map(input.who.filter((w) => w.connectionId === conn.id).map((w) => [w.remoteId, w])).values()];
          const base = { connectionId: conn.id, label: labelOf(conn), type: conn.type };
          if (!boundTracker(conn)?.people) return { ...base, people: [], cards: [] as OversightCard[], failed: t("server.people.notSupported", { provider: providerName(conn.type) }) };
          // One person after the other: each read keeps to the connection's call budget, so people read side
          // by side would multiply its rate.
          const read: PromiseSettledResult<{ remoteId: string | null; got: Awaited<ReturnType<typeof issuesOfPerson>> }>[] = [];
          for (const one of wanted.map((w) => async () => {
              const who: Assignee = w.remoteId === null ? { kind: "nobody" } : { kind: "person", remoteId: w.remoteId };
              const got = await issuesOfPerson(ctx.user.id, conn, who, input.fresh);
              // Someone else's: in the audit log once per person and session (my own issues aren't oversight).
              const mine = w.remoteId !== null && w.remoteId === conn.remoteAccountId;
              const once = `${ctx.sessionId ?? ctx.user.id}|${conn.id}|${w.remoteId ?? "~"}`;
              if (!mine && !told.has(once)) {
                told.add(once);
                if (told.size > 10_000) told.delete(told.values().next().value!);
                await recordRead(ctx, "people.issues", { target: { type: "connection", id: conn.id }, after: { connectionId: conn.id, remoteId: w.remoteId, nobody: w.remoteId === null } });
              }
              return { remoteId: w.remoteId, got };
            })) {
            try {
              read.push({ status: "fulfilled", value: await one() });
            } catch (reason) {
              read.push({ status: "rejected", reason });
            }
          }
          const failedOne = read.find((r): r is PromiseRejectedResult => r.status === "rejected");
          const ok = read.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
          // One card per issue, whoever of the people picked it came for.
          const cards = new Map<string, OversightCard>();
          for (const { remoteId, got } of ok) {
            for (const i of got.issues) {
              const had = cards.get(i.remoteId);
              cards.set(i.remoteId, had ? { ...had, picked: [...had.picked, remoteId] } : cardOf(conn, i, [remoteId]));
            }
          }
          return {
            ...base,
            people: ok.map(({ remoteId, got }) => ({ remoteId, count: got.issues.length, total: got.total, complete: got.complete, at: got.at })),
            cards: [...cards.values()],
            failed: failedOne ? failure(failedOne.reason) : null,
          };
        }),
      );
      return { groups, total: groups.reduce((n, g) => n + g.cards.length, 0) };
    }),

  /** People found on one of the viewer's connections (name, login or e-mail); none when it can't. */
  search: oversee
    .input(z.object({ connectionId: z.number().int().positive(), text: z.string().trim().min(1).max(100) }))
    .query(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.connectionId);
      if (!boundTracker(conn)?.people) return { items: [], complete: true, failed: t("server.people.notSupported", { provider: providerName(conn.type) }) };
      try {
        const found = await searchPeople(ctx.user.id, conn, input.text);
        return { items: found.items.map((p) => ({ remoteId: p.remoteId, name: p.name, avatarUrl: p.avatarUrl ?? null, handle: p.handle ?? null, isMe: p.remoteId === conn.remoteAccountId })), complete: found.complete, failed: null };
      } catch (e) {
        return { items: [], complete: false, failed: failure(e) };
      }
    }),

  /**
   * The people the viewer's own catalogue already knows, per connection (assignees of the issues it
   * holds: followed projects bring others), with how many of those issues each has. No tracker call.
   */
  known: oversee.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ connectionId: issues.connectionId, remoteId: issues.assigneeId, name: sql<string>`max(${issues.assigneeName})`, count: sql<number>`count(*)::int` })
      .from(issues)
      .where(and(eq(issues.userId, ctx.user.id), ne(issues.assigneeId, ""), onLiveConnection))
      .groupBy(issues.connectionId, issues.assigneeId)
      .orderBy(sql`count(*) DESC`);
    return rows.map((r) => ({ connectionId: r.connectionId, remoteId: r.remoteId, name: r.name ?? r.remoteId, count: r.count }));
  }),
});
