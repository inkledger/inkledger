// How a repository of the server is said to whoever looks after it (Settings › Repository,
// docs/work/reference-code.md): one state, taken from the server's answer, one sentence for it and one
// next step. Nothing here decides who reads what.
import { isCopyError, type CopiesRunner, type CopyErrorCode, type RepositoryView, type RepoState } from "@contracts/code";
import type { Tone } from "@/lib/jira";
import { mediumDate } from "@/lib/dates";
import { dateFormat, numberFormat, t } from "@/i18n";

const when = (ms: number | Date) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(ms);

export const STATE_TONE: Readonly<Record<RepoState, Tone>> = {
  unassigned: "neutral",
  confirm: "warning",
  waitingRunner: "warning",
  preparing: "info",
  behind: "warning",
  failed: "danger",
  ready: "success",
};

/** The version of a copy people read: its branch, the commit and its date (ms, or ISO as an agent's sources have it). */
export const readyAt = ({ branch, commit, committedAt }: { branch: string | null; commit: string | null; committedAt: number | string | null }): string =>
  t("settings.ai.repos.says.ready", { branch: branch ?? "", commit: (commit ?? "").slice(0, 10), date: committedAt === null ? "" : when(new Date(committedAt)) });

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
  const ready = () => [readyAt(r.copy), r.copy.checkedAt === null ? null : t("settings.ai.repos.says.checked", { date: when(r.copy.checkedAt) })].filter(Boolean).join(" · ");
  if (r.state === "ready") return ready();
  if (r.state === "confirm") return nextStep(r, runner) === "history" ? says("history") : says("confirm");
  if (r.state === "behind") return [wrong, t("settings.ai.repos.says.behind", { at: readyAt(r.copy) })].filter(Boolean).join(" ");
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
export const sourceSeenOf = (r: RepositoryView) => ({ url: r.url, sourceVersion: r.sourceVersion, branch: r.branch });
export const accessSeenOf = (r: RepositoryView) => ({ ...sourceSeenOf(r), roleIds: [...r.readers.roleIds], teamIds: [...r.readers.teamIds] });

/** The server's CONFLICT: someone changed it since the window was opened. */
export const isConflict = (e: unknown): boolean =>
  typeof e === "object" && e !== null && "data" in e && typeof e.data === "object" && e.data !== null && "code" in e.data && e.data.code === "CONFLICT";

/** Something of a repository that isn't as a window showed it, and how it is now. */
export type RepoChange = { what: "name" | "url" | "branch" | "access" | "key" | "certificates" | "hostKey" | "readers" | "projects"; label: string; value: string };

/** What someone changed since a window was opened on `was`, in words. A token or a password is never shown: that it was replaced is all there is to say when nothing else differs. */
export function repoChanges(was: RepositoryView, now: RepositoryView): RepoChange[] {
  const label = (key: "key" | "certificates" | "hostKey" | "readers" | "projects") => t(`settings.ai.repos.changes.${key}`);
  const readers = now.readers.roleIds.length + now.readers.teamIds.length;
  const all: (RepoChange & { of: (r: RepositoryView) => unknown })[] = [
    { what: "name", label: t("settings.ai.repos.form.name"), value: now.name, of: r => r.name },
    { what: "url", label: t("settings.ai.repos.form.url"), value: now.url, of: r => r.url },
    { what: "branch", label: t("settings.ai.repos.form.branch"), value: now.branch ?? t("settings.ai.repos.form.branchDefault"), of: r => r.branch },
    { what: "access", label: t("settings.ai.repos.access.label"), value: [t(`settings.ai.repos.access.${now.accessKind}`), now.accessUser].filter(Boolean).join(" · "), of: r => [r.accessKind, r.accessUser] },
    ...(now.keyFingerprint ? [{ what: "key" as const, label: label("key"), value: now.keyFingerprint, of: (r: RepositoryView) => r.keyFingerprint }] : []),
    { what: "certificates", label: label("certificates"), value: now.certificates.map(c => c.subject).join(", ") || t("settings.ai.repos.changes.public"), of: r => r.certificates },
    { what: "hostKey", label: label("hostKey"), value: now.hostKeyFingerprint ?? t("settings.ai.repos.changes.toConfirm"), of: r => (now.accessKind === "ssh" ? [r.hostKeyFingerprint, r.hostKeyConfirmedAt] : null) },
    { what: "readers", label: label("readers"), value: readers ? t("settings.ai.repos.facts.readBy", { count: readers }) : t("settings.ai.repos.changes.nobody"), of: r => [[...r.readers.roleIds].sort(), [...r.readers.teamIds].sort()] },
    { what: "projects", label: label("projects"), value: now.scopeIds.length ? t("settings.ai.repos.facts.projects", { count: now.scopeIds.length }) : t("settings.ai.repos.changes.none"), of: r => [...r.scopeIds].sort() },
  ];
  const found = all.filter(c => JSON.stringify(c.of(was)) !== JSON.stringify(c.of(now))).map(({ what, label: said, value }) => ({ what, label: said, value }));
  if (found.length || now.mark === was.mark || now.accessKind === "ssh" || now.sourceVersion !== was.sourceVersion) return found;
  return [{ what: "access", label: t("settings.ai.repos.access.label"), value: t("settings.ai.repos.changes.replaced") }];
}

/** The list there is now, with the paths typed here that nobody has saved yet: none left out is lost for a conflict. */
export const mergedDeny = (now: readonly string[], seen: readonly string[], typed: readonly string[]): string[] => [...now, ...typed.filter(g => !seen.includes(g) && !now.includes(g))];

/** Bytes as gigabytes with one decimal, in the reader's language. */
export const inGb = (bytes: number): string => numberFormat({ minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1024 ** 3);
