// The trackers a user connects: as many as they like, of any built type,
// each tested live, renamed, reconnected or archived (archived: its issues
// leave the lists, its time stays).
import { env } from "../lib/env";
import { howOf, TOKEN_FORMS, webHostOf } from "../providers/forms";
import { assertSafeUrl } from "../lib/security";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import {
  connections,
  connectionSync,
  containers,
  issues,
  worklogs,
  worklogSinks,
  type Connection,
  type User,
} from "@db/schema";
import {
  TIME_SINK_TYPES,
  TRACKER_TYPES,
  type TimeSinkType,
  type TrackerType,
} from "@contracts/providers";
import { openSecret, sealSecret } from "../lib/crypto";
import { webhookPath } from "../hooks";
import { providerName } from "@contracts/providerNames";
import { SINKS, TRACKERS } from "../providers/catalog";
import {
  sinkAdapter,
  sinkStatus,
  trackerAdapter,
  trackerStatus,
} from "../providers/registry";
import { boundSink, COMPANIONS, trackerOfSink } from "../sync/extraSinks";
import { t } from "@contracts/i18n";
import { failureOf } from "@contracts/sync";
import { createRouter, protectedProcedure } from "../middleware";
import { record, type AuditRequest } from "../lib/audit";
import type { AuditAction } from "@contracts/audit";
import { pauseTimersOf } from "./timers";
import { getDb, uniqueViolation } from "../queries/connection";
import { callMeta } from "../lib/callMeta";
import { liveConnections } from "../queries/liveConnections";
import {
  confirmJiraLogin,
  jiraLoginInput,
  type JiraIdentity,
} from "../lib/jiraLogin";
import {
  connectionOptions,
  ownConnection,
  storeGitHubTokenSet,
  storeSecret,
} from "../providers/connections";
import { boundTracker, forgetProbes, freshError } from "../sync/engine";
import { providerCall } from "../providers/trpc";
import {
  pollDeviceLogin,
  startDeviceLogin,
} from "../providers/github/deviceLogin";
import { ghOk, type GitHubUser } from "../providers/github/client";

/** What a connection's service can do, as the catalogue declares it (a connection's probe may narrow it). */
function capabilitiesOf(type: string) {
  if (type in TRACKERS)
    return {
      role: "tracker" as const,
      capabilities: TRACKERS[type as TrackerType].capabilities,
      traits: TRACKERS[type as TrackerType].traits,
    };
  if (type in SINKS)
    return {
      role: "timeSink" as const,
      capabilities: SINKS[type as TimeSinkType].capabilities,
    };
  return null;
}

/** How a type is connected in the app. */

const label = z.string().trim().max(60).default("");

/** What a Jira login says of itself among a connection's options. */
const jiraLogin = (identity: JiraIdentity) => ({ deployment: identity.deployment, authType: identity.authType, username: identity.email });

/**
 * A Jira login confirmed live, as a connection's columns: over the options it had (`kept`), so a
 * reconnect keeps the user's settings (which issues are "mine", repositories left out…).
 */
const jiraColumns = (identity: JiraIdentity, kept: Record<string, unknown> = {}) => ({
  baseUrl: identity.siteUrl,
  remoteAccountId: identity.accountId,
  displayName: identity.displayName,
  avatarUrl: identity.avatarUrl,
  options: JSON.stringify({ ...kept, ...jiraLogin(identity) }),
  status: "ok" as const,
});

/** A connection's changeable options (its adapter's settings), each with its value now (the default when unset). */
function settingsOf(
  c: Connection
): { key: string; choices: readonly string[]; value: string }[] {
  const adapter = trackerAdapter(c.type as TrackerType);
  if (!adapter?.settings) return [];
  let parsed: unknown = {};
  try {
    parsed = adapter.parseOptions(connectionOptions(c));
  } catch {
    // unreadable options: the defaults show
  }
  return adapter.settings.map(s => {
    const v =
      parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)[s.key]
        : undefined;
    return { ...s, value: typeof v === "string" ? v : s.choices[0] };
  });
}

/** Its tracker's options with `excludeRepos` set, or null when that tracker has no such option. */
function withExcluded(c: Connection, repos: string[]): unknown {
  const adapter = trackerAdapter(c.type as TrackerType);
  if (!adapter) return null;
  try {
    return adapter.parseOptions({ ...connectionOptions(c), excludeRepos: repos });
  } catch {
    return null;
  }
}
const excludableOf = (c: Connection) => withExcluded(c, []) !== null;

/** A connection's options changed from what they are now, its row locked: two changes at once keep each other's. */
async function changeOptions(id: number, change: (now: Connection) => unknown): Promise<Connection> {
  return getDb().transaction(async (tx) => {
    const [now] = await tx.select().from(connections).where(eq(connections.id, id)).for("update");
    if (!now) throw new TRPCError({ code: "NOT_FOUND" });
    const [saved] = await tx.update(connections).set({ options: JSON.stringify(change(now)) }).where(eq(connections.id, id)).returning();
    return saved;
  });
}

/** The issue streams' last outcomes of these connections, by connection. */
async function issueSyncs(ids: number[]) {
  const rows = ids.length
    ? await getDb()
        .select({
          connectionId: connectionSync.connectionId,
          lastOkAt: connectionSync.lastOkAt,
          lastError: connectionSync.lastError,
          lastErrorAt: connectionSync.lastErrorAt,
        })
        .from(connectionSync)
        .where(
          and(
            inArray(connectionSync.connectionId, ids),
            eq(connectionSync.stream, "issues")
          )
        )
    : [];
  return new Map(rows.map(r => [r.connectionId, r]));
}

/** A connection as the app shows it (`syncs`: its stream's outcome, when read already for many). */
async function shown(c: Connection, syncs?: Awaited<ReturnType<typeof issueSyncs>>) {
  const sync = (syncs ?? (await issueSyncs([c.id]))).get(c.id);
  return {
    id: c.id,
    type: c.type,
    name: providerName(c.type),
    label: c.label,
    host: new URL(c.baseUrl).host,
    /** Where its pages open in a browser (its API may live elsewhere: api.github.com) */
    webHost: webHostOf(c.type, c.baseUrl),
    displayName: c.displayName,
    /** The user's own id on it ("me" in its issues) */
    remoteAccountId: c.remoteAccountId,
    // Plain text on the wire (the tRPC contract), whatever the column is typed as.
    status: c.status as string,
    // Kept on the wire for older clients: every connection is a normal one now.
    legacy: false,
    lastSyncAt: sync?.lastOkAt ?? null,
    lastError: freshError(sync?.lastError, sync?.lastErrorAt ?? null, sync?.lastOkAt ?? null),
    probedAt: c.probedAt,
    // Whether its tracker can leave some containers out of the sync (GitHub repositories).
    excludable: excludableOf(c),
    /** How it is connected, so reconnected (null: not from the app) */
    how: howOf(c.type as TrackerType),
    /** Built on a simulator, not verified on a real account: writes wait for the user (writesAllowed) */
    verified: statusOfType(c.type) !== "experimental",
    writesAllowed: c.writesAllowed === 1,
    /** A time sink standing in for one tracker connection (Tempo for its Jira): which kind, and which one (null: none chosen yet) */
    standsIn: COMPANIONS[c.type as TimeSinkType]
      ? {
          tracker: COMPANIONS[c.type as TimeSinkType]!.tracker,
          connectionId: trackerOfSink(c),
        }
      : null,
    /** The options the person may change, with their current value */
    settings: settingsOf(c),
    ...(capabilitiesOf(c.type) ?? { role: null, capabilities: null }),
  };
}

/** A tracker's or a time sink's build status, by type. */
const statusOfType = (type: string) =>
  (TIME_SINK_TYPES as readonly string[]).includes(type)
    ? sinkStatus(type as TimeSinkType)
    : trackerStatus(type as TrackerType);

const isJiraCloud = (siteUrl: string) => {
  try {
    return /\.atlassian\.net$/i.test(new URL(siteUrl).hostname);
  } catch {
    return false;
  }
};

/**
 * A self-hosted tracker is reached on the server's own network. In production with no
 * REMOTE_ALLOWED_HOSTS to bound it, only an admin adds one (a member could make the server
 * reach any address it can); listing the hosts there opens them to everyone.
 */
function assertMayAddSelfHosted(user: Pick<User, "role">) {
  if (
    env.isProduction &&
    env.remoteAllowedHosts.length === 0 &&
    user.role !== "admin"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: t("server.connections.selfHostedAdmin"),
    });
  }
}

/** A connection's change in the audit log (its secrets never: only the fields contracts/audit.ts keeps). */
function auditConnection(ctx: AuditRequest, action: AuditAction, conn: Pick<Connection, "id" | "userId">, after: Record<string, unknown>, before?: Record<string, unknown>) {
  return record(ctx, action, { target: { type: "connection", id: conn.id, ownerUserId: conn.userId }, before: before ?? null, after });
}

export const connectionsRouter = createRouter({
  /** The user's connections, with their service's name and what it can do: the app decides by capability, never by type. */
  list: protectedProcedure.query(async ({ ctx }) => {
    const rows = await liveConnections(ctx.user.id);
    const syncs = await issueSyncs(rows.map(r => r.id));
    return Promise.all(rows.map(r => shown(r, syncs)));
  }),

  /** Every tracker type, how it is connected, and whether inkledger can connect it yet. */
  catalog: protectedProcedure.query(() =>
    [...TRACKER_TYPES, ...TIME_SINK_TYPES].map(type => ({
      type,
      role: (TIME_SINK_TYPES as readonly string[]).includes(type)
        ? ("timeSink" as const)
        : ("tracker" as const),
      name: providerName(type),
      status: statusOfType(type),
      how: howOf(type),
      /** A token connection on a server of the user's own: its address is asked */
      asksAddress: TOKEN_FORMS[type]?.apiBase === null,
    }))
  ),

  /** A new Jira connection, its login confirmed live. Another account's Jira login stays theirs. */
  addJira: protectedProcedure
    .input(jiraLoginInput.extend({ label }))
    .mutation(async ({ input, ctx }) => {
      if (!isJiraCloud(input.siteUrl)) assertMayAddSelfHosted(ctx.user);
      const identity = await confirmJiraLogin(input, { refusedCode: "PRECONDITION_FAILED" });
      const db = getDb();
      const [taken] = await db
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            eq(connections.type, "jira"),
            eq(connections.baseUrl, identity.siteUrl),
            eq(connections.remoteAccountId, identity.accountId),
            ne(connections.userId, ctx.user.id),
            isNull(connections.archivedAt)
          )
        )
        .limit(1);
      if (taken)
        throw new TRPCError({
          code: "CONFLICT",
          message: t("server.auth.jiraAccountInUse"),
        });
      const [mine] = await db
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.userId, ctx.user.id),
            eq(connections.type, "jira"),
            eq(connections.baseUrl, identity.siteUrl),
            eq(connections.remoteAccountId, identity.accountId)
          )
        )
        .limit(1);
      // The same Jira account again: the one already there comes back (unarchived, new credentials).
      const [saved] = mine
        ? await db
            .update(connections)
            .set({
              ...jiraColumns(identity, connectionOptions(mine)),
              archivedAt: null,
              ...(input.label ? { label: input.label } : {}),
            })
            .where(eq(connections.id, mine.id))
            .returning()
        : await db
            .insert(connections)
            .values({
              userId: ctx.user.id,
              type: "jira",
              label: input.label,
              encryptedSecret: "",
              ...jiraColumns(identity),
            })
            // Added meanwhile (a double click): the same connection, as above.
            .onConflictDoUpdate({
              target: [connections.userId, connections.type, connections.baseUrl, connections.remoteAccountId],
              set: {
                ...jiraColumns(identity),
                options: sql`(${connections.options}::jsonb || ${JSON.stringify(jiraLogin(identity))}::jsonb)::text`,
                archivedAt: null,
                ...(input.label ? { label: input.label } : {}),
              },
            })
            .returning();
      await storeSecret(saved.id, identity.secret);
      await forgetProbes(saved.id);
      await auditConnection(ctx, "connections.add", saved, { type: "jira", label: saved.label, baseUrl: saved.baseUrl, selfHosted: !isJiraCloud(saved.baseUrl) });
      return shown(saved);
    }),

  /** New credentials for a connection, for the same account on the same site. */
  reconnectJira: protectedProcedure
    .input(jiraLoginInput.extend({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      if (!isJiraCloud(input.siteUrl)) assertMayAddSelfHosted(ctx.user);
      const conn = await ownConnection(ctx.user.id, input.id);
      const failures = await getDb()
        .select({ lastError: connectionSync.lastError, lastErrorAt: connectionSync.lastErrorAt, lastOkAt: connectionSync.lastOkAt })
        .from(connectionSync)
        .where(eq(connectionSync.connectionId, conn.id));
      const identity = await confirmJiraLogin(input, {
        refusedCode: "PRECONDITION_FAILED",
        captchaBefore: failures.some(f => failureOf(freshError(f.lastError, f.lastErrorAt, f.lastOkAt) ?? "")?.signInDenied === true),
        knownSite: input.siteUrl === conn.baseUrl,
      });
      if (
        identity.siteUrl !== conn.baseUrl ||
        identity.accountId !== conn.remoteAccountId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.otherAccount"),
        });
      }
      const [saved] = await getDb()
        .update(connections)
        .set(jiraColumns(identity, connectionOptions(conn)))
        .where(eq(connections.id, conn.id))
        .returning();
      await storeSecret(saved.id, identity.secret);
      await forgetProbes(saved.id);
      await auditConnection(ctx, "connections.reconnect", saved, { type: saved.type, baseUrl: saved.baseUrl });
      return shown(saved);
    }),

  /** Tries the connection live: who it signs in as, and what its service has on (kept for the app). */
  test: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const b = boundTracker(conn);
      if (!b)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: t("server.connections.notBuilt", {
            provider: providerName(conn.type),
          }),
        });
      const meta = () => callMeta(`test-${conn.id}`);
      const me = await providerCall(() => b.verify(meta()));
      const probe = await providerCall(() => b.probe(meta()));
      const [saved] = await getDb()
        .update(connections)
        .set({
          probe: JSON.stringify(probe),
          probedAt: new Date(),
          status: "ok",
        })
        .where(eq(connections.id, conn.id))
        .returning();
      return {
        connection: await shown(saved),
        signedInAs: me.name,
        sources: probe.activeSources.map(s => s.name),
      };
    }),

  /**
   * A tracker connected with a personal token (and its address when
   * self-hosted): the token tried live before anything is kept; the same
   * account again is the connection already there, with the new token.
   */
  connectToken: protectedProcedure
    .input(
      z.object({
        type: z.enum([...TRACKER_TYPES, ...TIME_SINK_TYPES]),
        baseUrl: z.string().trim().max(300).optional(),
        token: z.string().trim().min(8).max(4000),
        label,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const form = TOKEN_FORMS[input.type];
      const isSink = (TIME_SINK_TYPES as readonly string[]).includes(
        input.type
      );
      if (
        !form ||
        !(isSink
          ? sinkAdapter(input.type as TimeSinkType)
          : trackerAdapter(input.type as TrackerType))
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.notConnectable", {
            provider: providerName(input.type),
          }),
        });
      const baseUrl = (form.apiBase ?? input.baseUrl ?? "").replace(/\/+$/, "");
      if (!baseUrl)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.url.invalid"),
        });
      if (form.selfHosted) assertMayAddSelfHosted(ctx.user);
      await assertSafeUrl(baseUrl, {
        allowedHosts: form.selfHosted ? env.remoteAllowedHosts : [],
        network: form.selfHosted ? "private" : "public",
      }).catch((e: unknown) => {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: e instanceof Error ? e.message : String(e),
        });
      });
      const db = getDb();
      // One left half made by a process that stopped while asking (out of every list, never confirmed): gone.
      await db
        .delete(connections)
        .where(
          and(
            eq(connections.userId, ctx.user.id),
            eq(connections.type, input.type),
            eq(connections.baseUrl, baseUrl),
            isNotNull(connections.archivedAt),
            or(eq(connections.remoteAccountId, ""), like(connections.remoteAccountId, "pending:%")),
            lt(connections.createdAt, new Date(Date.now() - 5 * 60_000))
          )
        );
      const [made] = await db
        .insert(connections)
        .values({
          userId: ctx.user.id,
          type: input.type,
          label: input.label,
          baseUrl,
          // Its own until confirmed: two connects at once never meet on the unique index here.
          remoteAccountId: `pending:${randomBytes(8).toString("hex")}`,
          encryptedSecret: "",
          options: "{}",
          status: "ok",
          // Out of every pass and list until its token is confirmed (a sync must not take it half made).
          archivedAt: new Date(),
        })
        .returning();
      try {
        await storeSecret(made.id, input.token);
        const sealed = {
          ...made,
          encryptedSecret: sealSecret(input.token, made.id),
        };
        const b = isSink ? boundSink(sealed) : boundTracker(sealed);
        if (!b)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: t("server.connections.notConnectable", {
              provider: providerName(input.type),
            }),
          });
        const me = await providerCall(() =>
          b.verify({
            signal: AbortSignal.timeout(20_000),
            correlationId: `connect-${made.id}`,
          })
        );
        // The same account on the same server: that connection, with the new token.
        const settle = async () => {
          const [same] = await db
            .select()
            .from(connections)
            .where(
              and(
                eq(connections.userId, ctx.user.id),
                eq(connections.type, input.type),
                eq(connections.baseUrl, baseUrl),
                eq(connections.remoteAccountId, me.remoteId),
                ne(connections.id, made.id)
              )
            )
            .limit(1);
          if (same) {
            await db.delete(connections).where(eq(connections.id, made.id));
            await db
              .update(connections)
              .set({
                archivedAt: null,
                status: "ok",
                displayName: me.name,
                ...(input.label ? { label: input.label } : {}),
              })
              .where(eq(connections.id, same.id));
            await storeSecret(same.id, input.token);
            await forgetProbes(same.id);
            const [row] = await db
              .select()
              .from(connections)
              .where(eq(connections.id, same.id));
            await auditConnection(ctx, "connections.add", row, { type: row.type, label: row.label, baseUrl: row.baseUrl, selfHosted: form.selfHosted });
            return shown(row);
          }
          const [row] = await db
            .update(connections)
            .set({
              remoteAccountId: me.remoteId,
              displayName: me.name,
              avatarUrl: me.avatarUrl ?? null,
              status: "ok",
              archivedAt: null,
            })
            .where(eq(connections.id, made.id))
            .returning();
          await auditConnection(ctx, "connections.add", row, { type: row.type, label: row.label, baseUrl: row.baseUrl, selfHosted: form.selfHosted });
          return shown(row);
        };
        // Two connects of the same account at once: the one that lands second joins the first.
        return await settle().catch((e: unknown) => {
          if (uniqueViolation(e)) return settle();
          throw e;
        });
      } catch (e) {
        await db.delete(connections).where(eq(connections.id, made.id));
        throw e;
      }
    }),

  /** A new token for a token connection (the old one expired or was revoked): tried live first. */
  reconnectToken: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        token: z.string().trim().min(8).max(4000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const sealed = { ...conn, encryptedSecret: sealSecret(input.token, conn.id) };
      // A time sink (Tempo, Harvest, Clockify…) binds as a sink: as a tracker it never bound, and its reconnect always failed.
      const isSink = (TIME_SINK_TYPES as readonly string[]).includes(conn.type);
      const b = isSink ? boundSink(sealed) : boundTracker(sealed);
      if (!b || howOf(conn.type as TrackerType) !== "token")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.notConnectable", {
            provider: providerName(conn.type),
          }),
        });
      const me = await providerCall(() =>
        b.verify({
          signal: AbortSignal.timeout(20_000),
          correlationId: `reconnect-${conn.id}`,
        })
      );
      if (conn.remoteAccountId && me.remoteId !== conn.remoteAccountId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.otherAccount"),
        });
      await storeSecret(conn.id, input.token);
      await getDb()
        .update(connections)
        .set({ status: "ok" })
        .where(eq(connections.id, conn.id));
      await forgetProbes(conn.id);
      await auditConnection(ctx, "connections.reconnect", conn, { type: conn.type, baseUrl: conn.baseUrl });
      return { ok: true };
    }),

  /**
   * Writes on an adapter built on a simulator, not verified on a real
   * account yet: off until the user allows them on this connection.
   */
  allowWrites: protectedProcedure
    .input(z.object({ id: z.number().int().positive(), on: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      await getDb()
        .update(connections)
        .set({ writesAllowed: input.on ? 1 : 0 })
        .where(eq(connections.id, conn.id));
      await auditConnection(ctx, "connections.allowWrites", conn, { allowed: input.on }, { allowed: conn.writesAllowed === 1 });
      return { ok: true };
    }),

  /**
   * The tracker connection a time sink stands in for (Tempo: its Jira). From
   * now on that tracker's new worklogs are filed on the sink; older ones stay
   * the tracker's. Null: none, the tracker's own again for new worklogs.
   */
  standIn: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        trackerId: z.number().int().positive().nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const k = COMPANIONS[conn.type as TimeSinkType];
      if (!k)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.noStandIn", {
            provider: providerName(conn.type),
          }),
        });
      let account: string | null = null;
      if (input.trackerId !== null) {
        const tracker = await ownConnection(ctx.user.id, input.trackerId);
        if (tracker.type !== k.tracker || tracker.archivedAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: t("server.connections.noStandIn", {
              provider: providerName(conn.type),
            }),
          });
        account = tracker.remoteAccountId;
      }
      const options = connectionOptions(conn);
      // Time it filed for its current tracker and hasn't sent yet: moving the stand-in now would
      // leave it filed nowhere (the tracker's rows wait for this sink). Sent, or discarded, first.
      const current =
        typeof options[k.option] === "number"
          ? (options[k.option] as number)
          : null;
      if (current !== null && current !== input.trackerId) {
        const [waiting] = await getDb()
          .select({ id: worklogSinks.id })
          .from(worklogSinks)
          .innerJoin(worklogs, eq(worklogs.id, worklogSinks.worklogId))
          .where(
            and(
              eq(worklogSinks.sinkConnectionId, conn.id),
              ne(worklogSinks.state, "synced"),
              eq(worklogs.connectionId, current)
            )
          )
          .limit(1);
        if (waiting)
          throw new TRPCError({
            code: "CONFLICT",
            message: t("server.connections.standInBusy", {
              provider: providerName(conn.type),
            }),
          });
      }
      await changeOptions(conn.id, (now) => {
        const rest = Object.fromEntries(
          Object.entries(connectionOptions(now)).filter(
            ([key]) => key !== k.option && key !== "accountId"
          )
        );
        return input.trackerId === null
          ? rest
          : { ...rest, [k.option]: input.trackerId, accountId: account };
      });
      await forgetProbes(conn.id);
      await auditConnection(ctx, "connections.standIn", conn, { trackerId: input.trackerId }, { trackerId: current });
      return { ok: true };
    }),

  /** Signing in to GitHub: the code to enter on github.com. */
  githubStart: protectedProcedure
    .input(z.object({ label }))
    .mutation(async ({ ctx, input }) => {
      return providerCall(() => startDeviceLogin(ctx.user.id, input.label));
    }),

  /** Whether the user authorized on GitHub; once they did, the connection (made, or the same account's updated). */
  githubPoll: protectedProcedure
    .input(z.object({ flowId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const r = await providerCall(() =>
        pollDeviceLogin(ctx.user.id, input.flowId)
      );
      if (r.state !== "authorized") return r;
      const apiBase = "https://api.github.com";
      const me = await providerCall(() =>
        ghOk<GitHubUser>({ apiBase, token: r.tokens.accessToken }, "/user")
      );
      const db = getDb();
      const values = {
        baseUrl: apiBase,
        remoteAccountId: String(me.id),
        displayName: me.name || me.login,
        avatarUrl: me.avatar_url ?? null,
        status: "ok" as const,
      };
      const [mine] = await db
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.userId, ctx.user.id),
            eq(connections.type, "github"),
            eq(connections.baseUrl, apiBase),
            eq(connections.remoteAccountId, values.remoteAccountId)
          )
        )
        .limit(1);
      // The same account signed in again (a reconnect): its options (repositories left out…) stay.
      const [saved] = mine
        ? await db
            .update(connections)
            .set({
              ...values,
              archivedAt: null,
              ...(r.label ? { label: r.label } : {}),
            })
            .where(eq(connections.id, mine.id))
            .returning()
        : await db
            .insert(connections)
            .values({
              userId: ctx.user.id,
              type: "github",
              label: r.label,
              encryptedSecret: "",
              options: "{}",
              ...values,
            })
            .returning();
      await storeGitHubTokenSet(saved.id, r.tokens);
      await forgetProbes(saved.id);
      await auditConnection(ctx, mine ? "connections.reconnect" : "connections.add", saved, { type: "github", label: saved.label, baseUrl: apiBase });
      return { state: "done" as const, connection: await shown(saved) };
    }),

  /** The containers (repositories, projects) the connection has seen, and whether each is left out of the sync. */
  containers: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const excluded = new Set(
        ((connectionOptions(conn).excludeRepos as string[] | undefined) ?? []).map(k =>
          k.toLowerCase()
        )
      );
      const rows = await getDb()
        .select({
          id: containers.id,
          key: containers.key,
          name: containers.name,
        })
        .from(containers)
        .where(eq(containers.connectionId, conn.id))
        .orderBy(asc(containers.key));
      return rows.map(c => ({
        ...c,
        excluded: excluded.has(c.key.toLowerCase()),
      }));
    }),

  /**
   * Which repositories to leave out of the sync. Their issues leave the
   * lists at once (gone, "excluded"; their time stays); one brought back
   * returns with the next sync, a full one.
   */
  setExcluded: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        keys: z.array(z.string().min(1).max(200)).max(500),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      if (!excludableOf(conn))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.connections.notExcludable", {
            provider: providerName(conn.type),
          }),
        });
      const db = getDb();
      await changeOptions(conn.id, (now) => withExcluded(now, input.keys) ?? connectionOptions(now));
      const lower = input.keys.map(k => k.toLowerCase());
      if (lower.length) {
        await db
          .update(issues)
          .set({ goneAt: new Date(), goneReason: "excluded" })
          .where(
            and(
              eq(issues.connectionId, conn.id),
              isNull(issues.goneAt),
              sql`lower(${issues.projectKey}) IN (${sql.join(
                lower.map(k => sql`${k}`),
                sql`, `
              )})`
            )
          );
      }
      // The next sync reads everything again: what came back returns, what is left out stays gone.
      await db
        .update(connectionSync)
        .set({ checkpoint: null })
        .where(
          and(
            eq(connectionSync.connectionId, conn.id),
            eq(connectionSync.stream, "issues")
          )
        );
      await forgetProbes(conn.id);
      await auditConnection(ctx, "connections.setExcluded", conn, { count: input.keys.length });
      return { excluded: input.keys.length };
    }),

  /**
   * Webhooks of a connection (D5, off by default): whether its tracker sends
   * them, and when on the address and secret to register there.
   */
  webhook: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const check = trackerAdapter(conn.type as TrackerType)?.webhook;
      // Declared but not wired yet: shown disabled with a note, never on.
      if (check?.ready === false)
        return { available: false, on: false as const, reason: "pollingOnly" as const };
      const available = !!check;
      if (!available || !conn.webhookSecret)
        return { available, on: false as const };
      const secret = openSecret(conn.webhookSecret, conn.id).plain;
      return {
        available,
        on: true as const,
        path: webhookPath(secret, conn.id),
        secret,
      };
    }),

  /** Webhooks on (a new secret, so a new address) or off (deliveries refused). */
  setWebhook: protectedProcedure
    .input(z.object({ id: z.number().int().positive(), on: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const check = trackerAdapter(conn.type as TrackerType)?.webhook;
      if (input.on && (!check || check.ready === false))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t(check ? "server.connections.webhooksNotReady" : "server.connections.noWebhooks"),
        });
      await getDb()
        .update(connections)
        .set({
          webhookSecret: input.on
            ? sealSecret(randomBytes(32).toString("base64url"), conn.id)
            : null,
        })
        .where(eq(connections.id, conn.id));
      await auditConnection(ctx, "connections.setWebhook", conn, { on: input.on }, { on: conn.webhookSecret !== null });
      return { ok: true };
    }),

  /** One of the connection's changeable options; the next pass reads everything again with it. */
  setOption: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        key: z.string().min(1).max(40),
        value: z.string().min(1).max(40),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const adapter = trackerAdapter(conn.type as TrackerType);
      const setting = adapter?.settings?.find(s => s.key === input.key);
      if (!adapter || !setting || !setting.choices.includes(input.value))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: t("server.input.invalid"),
        });
      const db = getDb();
      const saved = await changeOptions(conn.id, (now) => {
        const next = { ...connectionOptions(now), [input.key]: input.value };
        adapter.parseOptions(next);
        return next;
      });
      await db
        .update(connectionSync)
        .set({ checkpoint: null })
        .where(
          and(
            eq(connectionSync.connectionId, conn.id),
            eq(connectionSync.stream, "issues")
          )
        );
      await auditConnection(ctx, "connections.setOption", saved, { key: input.key, value: input.value }, { key: input.key, value: connectionOptions(conn)[input.key] ?? null });
      return shown(saved);
    }),

  rename: protectedProcedure
    .input(z.object({ id: z.number().int().positive(), label }))
    .mutation(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      const [saved] = await getDb()
        .update(connections)
        .set({ label: input.label })
        .where(eq(connections.id, conn.id))
        .returning();
      await auditConnection(ctx, "connections.rename", saved, { label: saved.label }, { label: conn.label });
      return shown(saved);
    }),

  /** Archived: its issues leave every list and its sync stops; its time stays. Adding it again brings it back. */
  archive: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const conn = await ownConnection(ctx.user.id, input.id);
      await getDb()
        .update(connections)
        .set({ archivedAt: new Date() })
        .where(eq(connections.id, conn.id));
      // Nothing can run on there any more: its timers stop counting.
      await pauseTimersOf(ctx.user.id, conn.id);
      await auditConnection(ctx, "connections.archive", conn, {});
      return { ok: true };
    }),
});
