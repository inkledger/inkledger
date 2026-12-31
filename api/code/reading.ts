// Reading the repositories the server keeps, as one person (docs/work/reference-code.md): which ones a
// call is about, the runner asked, and, before anything leaves, whether it may still. Whatever leaves (a
// part to the app, a text to the Desk's model) passes `checked`: what it was read from must be open to
// the reader now, by the rules the answer was made with, and the reading written down. What was already
// sent can't be taken back; nothing more follows it.
import type { CodeRefusal, CodeReply, SourceRead } from "@contracts/code";
import type { MessageKey } from "@contracts/i18n";
import { foldersAsked, parseCodeCall, type CodeCallName, type Remote } from "./tools";
import type { MoreRequest, LeaveRequest, ReadAnswer, ReadRequest } from "./runner/protocol";

/** A repository open to the reader, as it stands now. */
export type OpenSource = {
  id: number;
  /** Its identity (tools.ts sourceKeyOf) */
  key: string;
  name: string;
  folder: string;
  deny: string[];
  rulesId: string;
  /** Where it comes from (null: not told by its address): what tells a submodule */
  remote: Remote | null;
  /** No copy yet, and the last try at one failed: not one being made */
  failed: boolean;
};
export type Opened = { ok: true; sources: OpenSource[] } | { ok: false; code: Extract<CodeRefusal, "none" | "off" | "signInAgain" | "provisioningOff" | "runnerOff" | "runnerDown" | "runnerOutdated"> };

/** What the app holds from the conversation so far, and what it reads by itself. */
export type Held = {
  /** The version kept of each repository, by identity */
  pins: Record<string, string>;
  /** Which repository each folder was, as the answers said */
  seen: Record<string, string>;
  /** Repositories the reader has here on their computer (ids): left out of a search over all of them */
  local: number[];
};
export type CodeAsk = Held & { tool: CodeCallName; args: unknown };

export type ReadingRunner = { read(req: ReadRequest): Promise<ReadAnswer>; more(req: MoreRequest): Promise<ReadAnswer>; leave(req: LeaveRequest): Promise<void> };
export type ReadingDeps = {
  /** Who reads, as the runner tells one from another */
  reader: string;
  /** Asked anew each time: what is open to them, by which rules. `held`: an answer is here already, so whether the runner is there no longer counts */
  open(held?: boolean): Promise<Opened>;
  runner: ReadingRunner;
  /** The runner can't be reached, or is at its limit: why, else null */
  runnerRefusal(e: unknown): Extract<CodeRefusal, "runnerDown" | "busy"> | null;
  /** The reading written down (audit); throws when it can't be */
  note(read: readonly { source: OpenSource; commit: string }[]): Promise<void>;
  say: (key: MessageKey, params?: Record<string, string | number>) => string;
};

/** Each refusal in words (the others say their own). */
export const SAID: Record<Exclude<CodeRefusal, "moved" | "sourceChanged" | "badCall">, MessageKey> = {
  unknown: "server.code.unknown",
  none: "server.code.none",
  off: "server.code.off",
  signInAgain: "server.code.signInAgain",
  provisioningOff: "server.code.provisioningOff",
  preparing: "server.code.preparing",
  commitGone: "server.code.versionGone",
  busy: "server.code.busy",
  cancelled: "server.code.cancelled",
  ticketGone: "server.code.ticketGone",
  timedOut: "server.code.timedOut",
  tooBig: "server.code.tooBig",
  runnerOff: "server.code.noRunner",
  runnerDown: "server.code.runnerDown",
  runnerOutdated: "server.code.runnerOutdated",
  auditUnavailable: "server.code.auditUnavailable",
};

const refused = (code: CodeRefusal, message: string, forget: { folders?: string[]; keys?: string[] } = {}): CodeReply => ({ status: "refused", code, message, forget: { folders: forget.folders ?? [], keys: forget.keys ?? [] } });

/** How big it was, or past how much it was stopped ("> 32 MB"), as the runner says it. */
function tooBig(say: ReadingDeps["say"], detail: string | null): string {
  const [, over, size] = /^(> )?(\d+) MB$/.exec(detail ?? "") ?? [];
  return size === undefined ? say(SAID.tooBig) : say(over ? "server.code.tooBigOver" : "server.code.tooBigOf", { size });
}

type Named = { ok: true; sources: OpenSource[]; aliases: Map<string, string> } | { ok: false; reply: CodeReply };

/** The repositories these folders are: a name that meant another one in this conversation is never read in silence. */
function named(folders: readonly string[], open: readonly OpenSource[], seen: Held["seen"], say: ReadingDeps["say"]): Named {
  const sources = new Map<string, OpenSource>();
  const aliases = new Map<string, string>();
  for (const folder of folders) {
    const now = open.find((s) => s.folder === folder);
    const before = Object.hasOwn(seen, folder) ? seen[folder] : undefined;
    const same = before === undefined ? now : open.find((s) => s.key === before);
    if (now && same && now.key !== same.key) return { ok: false, reply: refused("moved", say("server.code.moved", { folder, now: same.folder }), { folders: [folder] }) };
    if (now && !same) return { ok: false, reply: refused("sourceChanged", say("server.code.sourceChanged", { folder }), { folders: [folder], keys: before === undefined ? [] : [before] }) };
    if (!same) return { ok: false, reply: refused("unknown", say("server.code.unknown", { folder })) };
    sources.set(same.key, same);
    if (same.folder !== folder) aliases.set(folder, same.folder);
  }
  return { ok: true, sources: [...sources.values()], aliases };
}

/** What may leave of a runner's answer, now. */
async function checked(d: ReadingDeps, answer: ReadAnswer, /** The folders it was asked of, for a refusal */ asked: string): Promise<CodeReply> {
  if (answer.status === "pending") return { status: "pending", ticket: answer.ticket, ahead: answer.ahead };
  if (answer.status === "changed") return { status: "changed" };
  // Asked again once the text is here, not when it was asked for; of the person alone, as a runner being
  // replaced goes away right after its last answer.
  const open = await d.open(true);
  if (!open.ok) return refused(open.code, d.say(SAID[open.code]));
  const by = new Map(open.sources.map((s) => [s.key, s]));
  if (answer.status === "refused") {
    const about = answer.key === null ? undefined : by.get(answer.key);
    if (answer.code === "badCall") return refused("badCall", answer.detail ?? "");
    if (answer.code === "tooBig") return refused("tooBig", tooBig(d.say, answer.detail));
    // At the reader's own limit, not everyone's: the runner says which.
    if (answer.code === "busy" && answer.detail !== null) return refused("busy", answer.detail);
    if (answer.code === "preparing" && about?.failed) return refused("preparing", d.say("server.code.copyFailed", { folder: about.folder }));
    return refused(answer.code, d.say(SAID[answer.code], { folder: about?.folder ?? asked }), answer.code === "commitGone" && answer.key !== null ? { keys: [answer.key] } : {});
  }
  const read = answer.sources.flatMap((s) => {
    const source = by.get(s.key);
    return source?.rulesId === s.rulesId ? [{ source, at: s }] : [];
  });
  if (read.length !== answer.sources.length || answer.skipped.some((s) => !by.has(s.key))) return { status: "changed" };
  try {
    await d.note(read.map((r) => ({ source: r.source, commit: r.at.readCommit })));
  } catch {
    return refused("auditUnavailable", d.say(SAID.auditUnavailable));
  }
  return {
    status: "done",
    text: answer.text,
    part: answer.part,
    parts: answer.parts,
    ticket: answer.ticket,
    stamp: answer.stamp,
    sources: read.map(({ source, at }): SourceRead => ({ key: at.key, folder: source.folder, branch: at.branch, readCommit: at.readCommit, committedAt: at.committedAt, latestCommit: at.latestCommit })),
    skipped: answer.skipped.map((s) => ({ folder: by.get(s.key)?.folder ?? "", why: s.why === "preparing" && by.get(s.key)?.failed ? "failed" : s.why })),
    renamed: (answer.renamed ?? []).map(({ key, from }) => ({ from, to: by.get(key)?.folder ?? "" })),
    error: answer.error,
  };
}

async function answered(d: ReadingDeps, ask: () => Promise<ReadAnswer>, asked: string): Promise<CodeReply> {
  let answer: ReadAnswer;
  try {
    answer = await ask();
  } catch (e) {
    const code = d.runnerRefusal(e);
    if (code === null) throw e;
    return refused(code, d.say(SAID[code]));
  }
  return checked(d, answer, asked);
}

/** They are about one commit or one file: over several repositories they mean nothing. */
const ONE_ONLY = /^\s*(?:git\s+)?(?:show|diff|blame)\b/;

/** One of the tools, over the repositories it names or all of them. */
export async function readCodeAs(d: ReadingDeps, ask: CodeAsk): Promise<CodeReply> {
  const parsed = parseCodeCall(ask.tool, ask.args);
  if (!parsed.ok) return refused("badCall", parsed.error);
  const open = await d.open();
  if (!open.ok) return refused(open.code, d.say(SAID[open.code]));
  const folders = foldersAsked(parsed.call);
  let sources: OpenSource[];
  let local: OpenSource[] = [];
  let aliases = new Map<string, string>();
  if (folders) {
    const found = named(folders, open.sources, ask.seen, d.say);
    if (!found.ok) return found.reply;
    ({ sources, aliases } = found);
  } else {
    local = open.sources.filter((s) => ask.local.includes(s.id));
    sources = open.sources.filter((s) => !ask.local.includes(s.id));
    if (sources.length === 0) return refused("badCall", d.say("server.code.allLocal", { folders: local.map((s) => s.folder).join(", ") }));
  }
  if (folders === null && sources.length > 1 && parsed.call.tool === "git" && ONE_ONLY.test(parsed.call.args.command)) return refused("badCall", d.say("server.code.whichRepo", { names: sources.map((s) => s.folder).join(", ") }));
  const request: ReadRequest = {
    reader: d.reader,
    every: folders === null,
    ...(local.length ? { local: local.map((s) => s.key) } : {}),
    tool: parsed.call.tool,
    args: parsed.call.args,
    sources: sources.map((s) => ({ key: s.key, folder: s.folder, aliases: [...aliases].flatMap(([from, to]) => (to === s.folder ? [from] : [])), pinnedCommit: Object.hasOwn(ask.pins, s.key) ? ask.pins[s.key] : null, deny: s.deny, rulesId: s.rulesId, remote: s.remote })),
    linked: open.sources.flatMap((s) => (s.remote ? [{ folder: s.folder, ...s.remote }] : [])),
  };
  return answered(d, () => d.runner.read(request), folders?.join(", ") ?? "");
}

/** An answer that wasn't ready, or its next part. */
export async function moreCodeAs(d: ReadingDeps, ask: { ticket: string; part: number }): Promise<CodeReply> {
  const open = await d.open();
  if (!open.ok) return refused(open.code, d.say(SAID[open.code]));
  return answered(d, () => d.runner.more({ reader: d.reader, ticket: ask.ticket, part: ask.part, open: open.sources.map((s) => ({ key: s.key, rulesId: s.rulesId })) }), "");
}

/** The reader doesn't wait for it any more. */
export async function leaveCodeAs(d: ReadingDeps, ask: { ticket: string }): Promise<void> {
  await d.runner.leave({ reader: d.reader, ticket: ask.ticket });
}
