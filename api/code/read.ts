// Reading the server's copies of the repositories (docs/work/reference-code.md): what a person may read
// now, and one tool over one of them. The one way in, for the agent API and the Desk's chat: whether
// they read them at all and which are open to them is asked here at every call (access.ts), the paths
// never read go with it as they are today, and the runner does the reading. The first reading of a
// repository in a day is an audit event: who and which one, never at which commit or what was read.
import { createHmac } from "node:crypto";
import { asc, eq, inArray, lt } from "drizzle-orm";
import { aiProjectScopes, aiScopeRepositories, codeReads, type User } from "@db/schema";
import type { CodeReply, CodeSource, CodeSources } from "@contracts/code";
import { ALWAYS_DENIED, PRIVATE_GLOBS } from "@contracts/codeTools";
import { t } from "@contracts/i18n";
import { dayKey } from "@contracts/time";
import { recordIn, type AuditRequest } from "../lib/audit";
import { derivedKeys } from "../lib/crypto";
import { userById } from "../queries/accounts";
import { getDb } from "../queries/connection";
import { copyFailed, openFor, readingState, refusalOf, standingOf } from "./access";
import { leaveCodeAs, moreCodeAs, readCodeAs, SAID, type CodeAsk, type ReadingDeps, type ReadingRunner } from "./reading";
import { currentRunner, RunnerUnavailable } from "./runner/client";
import { remoteOf, sourceKeyOf } from "./tools";

type Reader = Pick<User, "id">;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** What a person's agents may read now, and why not when they can't. */
export async function sourcesOf(user: Reader, now = new Date()): Promise<CodeSources> {
  const [s, runner] = await Promise.all([standingOf(user.id, now), readingState()]);
  const reason = refusalOf(s, runner);
  // A sign-in too old shows nothing of them, their names neither.
  const repos = s && !s.signIn.over ? s.repos : [];
  const links = repos.length
    ? await getDb()
        .select({ id: aiScopeRepositories.repositoryId, key: aiProjectScopes.projectKey })
        .from(aiScopeRepositories)
        .innerJoin(aiProjectScopes, eq(aiProjectScopes.id, aiScopeRepositories.scopeId))
        .where(inArray(aiScopeRepositories.repositoryId, repos.map((r) => r.row.id)))
        .orderBy(asc(aiProjectScopes.projectKey))
    : [];
  const repositories = repos.map(
    ({ row: r, folder, deny }): CodeSource => ({
      id: r.id,
      key: sourceKeyOf(r),
      name: r.name,
      folder,
      branch: r.readyBranch,
      commit: r.readyCommit,
      committedAt: iso(r.readyAt),
      checkedAt: iso(r.checkedAt),
      behind: r.readyCommit !== null && r.copyError !== null,
      failed: copyFailed(r),
      projects: [...new Set(links.filter((l) => l.id === r.id).map((l) => l.key))],
      remotes: [remoteOf(r.url)].filter((x) => x !== null),
      excludes: excludedBy(deny),
    }),
  );
  return { on: s?.on ?? true, runner, reason, message: reason === null ? null : t(SAID[reason]), signIn: s?.signIn.until ? { until: s.signIn.until.toISOString(), soon: s.signIn.soon } : null, repositories };
}

// All that is never read, as its reader is told: once where a name alone and the same name in any folder mean the same.
const excludedBy = (deny: readonly string[]): string[] => {
  const told = (g: string) => deny.includes(g) || (/^\*\*\/[^/]+$/.test(g) && deny.includes(g.slice(3)));
  return [...deny, ...[...ALWAYS_DENIED, ...PRIVATE_GLOBS].filter((g) => !told(g))];
};

/** A reader as the runner tells one from another: the same on every node, and never who they are. */
export const readerId = (userId: number): string => createHmac("sha256", derivedKeys("inkledger:code-reader")[0]).update(String(userId)).digest("hex").slice(0, 32);

/**
 * What reading as this person needs (reading.ts): what is open to them asked anew each time, their
 * readings written down before anything leaves. `runner`: the one there is now, null when there is none.
 */
export function readingFor(user: Reader, runner: ReadingRunner | null): ReadingDeps {
  const none = () => Promise.reject(new RunnerUnavailable("unreachable", "none"));
  return {
    reader: readerId(user.id),
    open: (held) => openFor(user, new Date(), held),
    runner: runner ?? { read: none, more: none, leave: none },
    runnerRefusal: (e) => (e instanceof RunnerUnavailable ? (e.kind === "busy" ? "busy" : "runnerDown") : null),
    note: async (read) => {
      const who = await userById(user.id);
      if (!who || who.disabledAt) throw new Error("the reader is gone");
      // Who and which repository: not from where, nor with which key (what the plan promises readers).
      await noteReadings({ req: new Request("http://inkledger/"), user: who }, read.map((r) => r.source));
    },
    say: t,
  };
}

/** One of the tools, as `user`. `gone`: whoever asked left; the runner then stops what only they waited for. */
export function readCode(user: Reader, ask: CodeAsk, gone?: AbortSignal): Promise<CodeReply> {
  const runner = currentRunner();
  return readCodeAs(readingFor(user, runner && { read: (req) => runner.read(req, { signal: gone }), more: (req) => runner.more(req), leave: (req) => runner.leave(req) }), ask);
}
/** An answer that wasn't ready, or its next part, by its ticket. */
export const moreCode = (user: Reader, ask: { ticket: string; part: number }): Promise<CodeReply> => moreCodeAs(readingFor(user, currentRunner()), ask);
/** `user` doesn't wait for it any more. A runner that isn't there has nothing to leave. */
export const leaveCode = (user: Reader, ask: { ticket: string }): Promise<void> =>
  leaveCodeAs(readingFor(user, currentRunner()), ask).catch((e: unknown) => {
    if (!(e instanceof RunnerUnavailable)) throw e;
  });

/** The day's first reading of each repository, written down once whichever node answered, with its audit event: both or neither, and it fails when they can't be. */
async function noteReadings(who: AuditRequest & { user: User }, read: readonly { id: number; name: string }[], now = new Date()): Promise<void> {
  // In one order: two readings of the same ones never wait on each other. The audit chain is held last.
  const repos = [...new Map(read.map((r) => [r.id, r])).values()].sort((a, b) => a.id - b.id);
  if (repos.length === 0) return;
  const events = await getDb().transaction(async (tx) => {
    const first = new Set((await tx.insert(codeReads).values(repos.map((r) => ({ userId: who.user.id, repositoryId: r.id, day: dayKey(now) }))).onConflictDoNothing().returning({ id: codeReads.repositoryId })).map((r) => r.id));
    const written: { mirror: () => void }[] = [];
    for (const r of repos) if (first.has(r.id)) written.push(await recordIn(tx, who, "code.read", { target: { type: "aiRepository", id: r.id }, after: { name: r.name } }));
    return written;
  });
  for (const e of events) e.mirror();
}

/** The days kept only to tell a day's first reading: the audit log has the rest. */
export async function purgeCodeReads(now = Date.now()): Promise<void> {
  await getDb().delete(codeReads).where(lt(codeReads.day, dayKey(new Date(now - 7 * 86_400_000))));
}
