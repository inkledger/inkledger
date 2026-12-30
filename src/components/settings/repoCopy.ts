// How a repository of the server is said to whoever looks after it (Settings › Repository,
// docs/work/reference-code.md): one state, taken from the server's answer, one sentence for it and one
// next step. Nothing here decides who reads what.
import { isCopyError, type CopiesRunner, type CopyErrorCode, type RepositoryView, type RepoState } from "@contracts/code";
import type { Tone } from "@/lib/jira";
import { mediumDate } from "@/lib/dates";
import { dateFormat, numberFormat, t } from "@/i18n";

const when = (ms: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(ms);

export const STATE_TONE: Readonly<Record<RepoState, Tone>> = {
  unassigned: "neutral",
  confirm: "warning",
  waitingRunner: "warning",
  preparing: "info",
  behind: "warning",
  failed: "danger",
  ready: "success",
};

/** The commit people read, as a sentence says it. */
const readyAt = (r: RepositoryView) => ({ branch: r.copy.branch ?? "", commit: (r.copy.commit ?? "").slice(0, 10), date: r.copy.committedAt === null ? "" : when(r.copy.committedAt) });

/** What went wrong last: of the copy, or of the access tried by hand while there is none. */
export function faultOf(r: RepositoryView): CopyErrorCode | null {
  if (r.state !== "unassigned") return r.copy.error;
  return (r.status === "failed" || r.status === "hostKeyChanged") && isCopyError(r.errorCode) ? r.errorCode : null;
}

/** Over ssh nothing starts before an administrator trusts the host's key, and again when it shows another. */
const waitsForHostKey = (r: RepositoryView) => {
  const fault = faultOf(r);
  return r.accessKind === "ssh" && (r.hostKeyFingerprint === null || r.status === "hostKeyChanged" || fault === "hostKey" || fault === "hostKeyMissing");
};

/** What whoever looks after it does next; null: nothing, it goes on by itself. */
export type RepoStep = "hostKey" | "readers" | "history" | "publicKey" | "access" | "edit" | "update";

const FAULT_STEP: Readonly<Partial<Record<CopyErrorCode, RepoStep>>> = {
  keyUnreadable: "access",
  secretMoved: "access",
  certificate: "edit",
  redirect: "edit",
  repoRef: "edit",
  host: "edit",
};

export function nextStep(r: RepositoryView, runner: CopiesRunner): RepoStep | null {
  if (r.state === "waitingRunner") return null;
  if (r.copy.error === "otherHistory" && r.state === "confirm") return "history";
  // The host is asked for its key by the runner: without one, that waits.
  if (runner === "ok" && waitsForHostKey(r)) return "hostKey";
  const fault = faultOf(r);
  // A key refused is most often one not added on the git host yet; a token or a password is a wrong one.
  if (fault === "repoAuth") return r.accessKind === "ssh" ? "publicKey" : "access";
  const mend = fault === null ? undefined : FAULT_STEP[fault];
  if (mend) return mend;
  if (r.state === "unassigned" || r.state === "confirm") return "readers";
  return r.state === "behind" || r.state === "failed" ? "update" : null;
}

/** The state in a sentence or two: what is wrong first, then what people read. */
export function stateSays(r: RepositoryView, runner: CopiesRunner): string {
  const says = (key: "unassigned" | "hostKey" | "history" | "confirm" | "waitingRunner" | "preparing" | "failed") => t(`settings.ai.repos.says.${key}`);
  const fault = faultOf(r);
  const wrong = fault === null || fault === "otherHistory" ? null : t(`settings.ai.repos.fault.${fault}`);
  const ready = () => [t("settings.ai.repos.says.ready", readyAt(r)), r.copy.checkedAt === null ? null : t("settings.ai.repos.says.checked", { date: when(r.copy.checkedAt) })].filter(Boolean).join(" · ");
  if (r.state === "ready") return ready();
  if (r.state === "confirm") return nextStep(r, runner) === "history" ? says("history") : says("confirm");
  if (r.state === "behind") return [wrong, t("settings.ai.repos.says.behind", readyAt(r))].filter(Boolean).join(" ");
  if (r.state === "unassigned" || r.state === "preparing") return wrong ?? (nextStep(r, runner) === "hostKey" ? says("hostKey") : says(r.state));
  return [wrong, says(r.state)].filter(Boolean).join(" ");
}

const CERTIFICATE_WARN_MS = 30 * 86_400_000;

/** Where it is, how it is reached and how many it is open to: the quiet line under the sentence. */
export function repoFacts(r: RepositoryView, now: number): string {
  const readers = r.readers.roleIds.length + r.readers.teamIds.length;
  const ends = r.certificates.length ? Math.min(...r.certificates.map(c => c.expiresAt)) : null;
  return [
    r.url.replace(/^ssh:\/\//, ""),
    t(`settings.ai.repos.facts.kind.${r.accessKind}`),
    readers ? t("settings.ai.repos.facts.readBy", { count: readers }) : null,
    r.scopeIds.length ? t("settings.ai.repos.facts.projects", { count: r.scopeIds.length }) : null,
    ends === null || ends - now > CERTIFICATE_WARN_MS ? null : t(ends < now ? "settings.ai.repos.facts.certificateEnded" : "settings.ai.repos.facts.certificateEnds", { date: mediumDate(ends) }),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** How often the page asks again: soon while something is on its way, now and then otherwise. */
export const refreshEvery = (list: readonly RepositoryView[] | undefined, looking: boolean): number =>
  looking || list?.some(r => r.state === "preparing" || r.state === "waitingRunner") ? 5_000 : 30_000;

/** What a window was opened on, sent back with its save: the server writes only if it is still so. */
export const accessSeenOf = (r: RepositoryView) => ({ url: r.url, sourceVersion: r.sourceVersion, roleIds: [...r.readers.roleIds], teamIds: [...r.readers.teamIds] });

/** The server's CONFLICT: someone changed it since the window was opened. */
export const isConflict = (e: unknown): boolean =>
  typeof e === "object" && e !== null && "data" in e && typeof e.data === "object" && e.data !== null && "code" in e.data && e.data.code === "CONFLICT";

/** The list there is now, with the paths typed here that nobody has saved yet: none left out is lost for a conflict. */
export const mergedDeny = (now: readonly string[], seen: readonly string[], typed: readonly string[]): string[] => [...now, ...typed.filter(g => !seen.includes(g) && !now.includes(g))];

/** Bytes as gigabytes with one decimal, in the reader's language. */
export const inGb = (bytes: number): string => numberFormat({ minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1024 ** 3);
