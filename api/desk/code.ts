// The code the Desk's chat reads (docs/work/desk.md, docs/work/reference-code.md): the same calls over the
// server's copies as a person's agents have, with their session instead of a key. The page asks for
// each reading and sends the text on to the model (chat.ts), so there are two ways out and both are
// asked about at that moment: to the page (api/code/reading.ts), and from the page to the model (openNow).
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import type { User } from "@db/schema";
import type { CodeReply } from "@contracts/code";
import { DESK_CODE_PATHS, DESK_CODE_TOOLS, type DeskCodeAnswer, type DeskCodeTool, type DeskReadMark, type DeskRepo } from "@contracts/deskChat";
import { t } from "@contracts/i18n";
import { aiFor } from "../ai/registry";
import { currentRunner, leaveCodeAs, moreCodeAs, readCodeAs, readingFor, sourcesOf, type CodeCallName, type OpenSource, type ReadingDeps } from "../code";
import { restUser } from "../context";
import { createRateLimiter } from "../lib/security";

const CALL_OF: Record<DeskCodeTool, CodeCallName> = { code_glob: "glob", code_grep: "grep", code_read: "read", code_git: "git" };

/**
 * A question takes a few searches and up to twelve rounds of a few calls: a page gone wrong is stopped. The
 * parts of what was admitted are counted apart, as an agent's are (ops/config.ts agentCodeParts).
 */
export const limits = { asked: createRateLimiter(300, 60_000), parts: createRateLimiter(6_000, 60_000) };

const sourceKey = z.string().regex(/^\d{1,10}\.\d{1,10}\.[0-9a-f]{12}$/);
/** Repositories a question may keep, or a text may come from: as many as one reading takes. */
const REPOS_MAX = 500;
const atMost = (n: number) => (r: Record<string, string>) => Object.keys(r).length <= n;
export const marksSchema = z.array(z.strictObject({ key: sourceKey, rulesId: z.string().regex(/^[0-9a-f]{12}$/) })).max(REPOS_MAX);
const readSchema = z.strictObject({
  tool: z.enum(DESK_CODE_TOOLS),
  args: z.record(z.string(), z.unknown()),
  pins: z.record(sourceKey, z.string().regex(/^[0-9a-f]{40,64}$/)).refine(atMost(REPOS_MAX)),
  seen: z.record(z.string().min(1).max(200), sourceKey).refine(atMost(REPOS_MAX)),
});
const ticket = z.string().regex(/^[\w-]{32}$/);
const moreSchema = z.strictObject({ ticket, part: z.number().int().min(1).max(1_000_000) });
const leaveSchema = z.strictObject({ ticket });

/** Reading as this person, and what each answer was read from, by the very rules it was let out with. */
function readerFor(user: Pick<User, "id">, signal: AbortSignal): { deps: ReadingDeps; told: (reply: CodeReply) => DeskCodeAnswer } {
  const runner = currentRunner();
  const base = readingFor(user, runner && { read: (r) => runner.read(r, { signal }), more: (r) => runner.more(r, { signal }), leave: (r) => runner.leave(r) });
  // What was open the last time it was asked: right before the answer was let out.
  let open: OpenSource[] = [];
  return {
    deps: {
      ...base,
      open: async (held) => {
        const now = await base.open(held);
        open = now.ok ? now.sources : [];
        return now;
      },
    },
    told: (reply) => {
      if (reply.status !== "done") return { reply, marks: [] };
      const read = new Set(reply.sources.map((s) => s.key));
      const named = new Set(reply.skipped.map((s) => s.folder));
      return { reply, marks: open.filter((s) => read.has(s.key) || named.has(s.folder)).map(({ key, rulesId }) => ({ key, rulesId })) };
    },
  };
}

/** Whether a text read before may go to the model now: every repository it is from still open to the person, by the same rules. */
export async function openNow(user: Pick<User, "id">): Promise<(marks: readonly DeskReadMark[]) => boolean> {
  const now = await readingFor(user, null).open(true);
  const rules = new Map(now.ok ? now.sources.map((s) => [s.key, s.rulesId]) : []);
  return (marks) => marks.every((m) => rules.get(m.key) === m.rulesId);
}

/** The repositories the chat may read for these projects' issues, the linked ones first, or why none now. */
export async function deskRepos(user: Pick<User, "id">, projectKeys: readonly string[]): Promise<{ reason: Awaited<ReturnType<typeof sourcesOf>>["reason"]; message: string | null; repositories: DeskRepo[] }> {
  const { runner, reason, message, repositories } = await sourcesOf(user);
  // The module is off, whatever is open to them: the page says nothing of code.
  if (runner === "off") return { reason: "runnerOff", message, repositories: [] };
  if (reason !== null) return { reason, message, repositories: [] };
  const repos = repositories.map((r): DeskRepo => ({ key: r.key, name: r.name, folder: r.folder, branch: r.branch, commit: r.commit, linked: r.projects.some((p) => projectKeys.includes(p)) }));
  return { reason, message, repositories: [...repos.filter((r) => r.linked), ...repos.filter((r) => !r.linked)] };
}

/**
 * POST /api/desk/code/read `{ tool, args, pins, seen }`: one call over the repositories open to the
 * session's person, as `{ reply, marks }`: contracts/code.ts's reply, and what it was read from, to send
 * back with the text. `more` `{ ticket, part }`: an answer that wasn't ready, or its next part. `leave`
 * `{ ticket }`: nobody waits for it. For whoever has the chat, nobody else.
 */
export function registerDeskCodeRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  app.on("POST", [DESK_CODE_PATHS.read, DESK_CODE_PATHS.more, DESK_CODE_PATHS.leave], async (c) => {
    c.header("Cache-Control", "no-store");
    const who = await restUser(c.req.raw);
    if (!("user" in who)) return c.json({ error: who.error }, who.status);
    if (!(await aiFor(who.user, "deskChat")).ok) return c.json({ error: t("server.auth.notAllowed") }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    const invalid = () => c.json({ error: t("server.deskChat.invalid") }, 400);
    const signal = c.req.raw.signal;
    const { deps, told } = readerFor(who.user, signal);
    // Never held back: it only frees what a reading holds.
    if (c.req.path === DESK_CODE_PATHS.leave) {
      const p = leaveSchema.safeParse(body);
      if (!p.success) return invalid();
      // The runner forgets it by itself when it can't be told.
      await leaveCodeAs(deps, p.data).catch(() => undefined);
      return c.json({ ok: true });
    }
    const wait = (c.req.path === DESK_CODE_PATHS.more ? limits.parts : limits.asked).hit(String(who.user.id));
    if (wait > 0) return c.json({ error: t("server.rateLimit.tooMany", { count: wait }) }, 429, { "Retry-After": String(wait) });
    let reply: CodeReply;
    try {
      if (c.req.path === DESK_CODE_PATHS.more) {
        const p = moreSchema.safeParse(body);
        if (!p.success) return invalid();
        reply = await moreCodeAs(deps, p.data);
      } else {
        const p = readSchema.safeParse(body);
        if (!p.success) return invalid();
        reply = await readCodeAs(deps, { tool: CALL_OF[p.data.tool], args: p.data.args, pins: p.data.pins, seen: p.data.seen, local: [] });
      }
    } catch (e) {
      // Whoever asked is gone: nobody reads this.
      if (signal.aborted) return c.json({ error: "" }, 503);
      throw e;
    }
    if (signal.aborted && (reply.status === "pending" || reply.status === "done") && reply.ticket !== null) await leaveCodeAs(deps, { ticket: reply.ticket }).catch(() => undefined);
    return c.json(told(reply));
  });
}
