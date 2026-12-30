// What a repository's form says to the server (Settings › Repository): the access as typed, a link
// pasted from the browser, and beside which field a refusal goes. The server checks everything again.
import type { AiRepoProblem } from "@contracts/aiPlanning";
import { linkCredential, readRepoLink, type AccessKind, type RepositoryView } from "@contracts/code";

export type KeySource = "generate" | "paste" | "same";
export type AccessDraft = { kind: AccessKind; source: KeySource; privateKey: string; sameAs: number | null; user: string; secret: string };
export const emptyAccess = (kind: AccessKind): AccessDraft => ({ kind, source: "generate", privateKey: "", sameAs: null, user: "", secret: "" });

export type KeyInput =
  | { kind: "generate" }
  | { kind: "paste"; privateKey: string }
  | { kind: "same"; repositoryId: number }
  | { kind: "token"; user: string | null; secret: string }
  | { kind: "password"; user: string; secret: string };

/** The access as the server takes it; null while something is missing. */
export function keyOf(d: AccessDraft): KeyInput | null {
  if (d.kind === "token") return d.secret.trim() ? { kind: "token", user: d.user.trim() || null, secret: d.secret } : null;
  if (d.kind === "password") return d.user.trim() && d.secret ? { kind: "password", user: d.user.trim(), secret: d.secret } : null;
  if (d.source === "paste") return d.privateKey.trim() ? { kind: "paste", privateKey: d.privateKey } : null;
  if (d.source === "same") return d.sameAs === null ? null : { kind: "same", repositoryId: d.sameAs };
  return { kind: "generate" };
}

export type RepoField = "name" | "url" | "branch" | "privateKey" | "sameAs" | "user" | "secret" | "ca";

const PROBLEM_FIELD: Readonly<Record<AiRepoProblem, RepoField | null>> = {
  address: "url",
  host: "url",
  linkSecret: "url",
  access: "url",
  linkBranch: "branch",
  format: "privateKey",
  encrypted: "privateKey",
  type: "privateKey",
  count: "privateKey",
  secret: "secret",
  certificate: "ca",
  sameKey: "sameAs",
  sharedKey: null,
};
export const fieldOf = (p: AiRepoProblem): RepoField | null => PROBLEM_FIELD[p];

/** The first field a refused call named ("key.secret" → secret); null: none of this form's. */
export function refusedField(e: unknown): RepoField | null {
  if (typeof e !== "object" || e === null || !("data" in e)) return null;
  const data: unknown = e.data;
  if (typeof data !== "object" || data === null || !("fields" in data) || typeof data.fields !== "object" || data.fields === null) return null;
  const known: readonly RepoField[] = ["name", "url", "branch", "privateKey", "user", "secret", "ca"];
  const parts = Object.keys(data.fields).flatMap(k => k.split("."));
  return known.find(f => parts.includes(f)) ?? null;
}

type Place = { ssh: boolean; host: string; port: number; path: string };

/** An address read as the server writes it back, to tell whether it leads elsewhere; null: not one yet. */
function placeOf(raw: string): Place | null {
  const s = raw.trim();
  const scp = /^([^@/:]+)@([^:/[\]]+):(?!\/\/)\/*(.+)$/.exec(s);
  if (scp) return { ssh: true, host: scp[2].toLowerCase(), port: 22, path: `${scp[1]}@${scp[3]}` };
  const url = /^(ssh|https):\/\/(?:([^@/]+)@)?(\[[^\]]+\]|[^:/]+)(?::(\d{1,5}))?\/(.+)$/i.exec(s);
  if (!url) return null;
  const ssh = url[1].toLowerCase() === "ssh";
  return { ssh, host: url[3].toLowerCase(), port: url[4] ? Number(url[4]) : ssh ? 22 : 443, path: ssh ? `${url[2] ?? ""}@${url[5]}` : url[5].replace(/\/+$/, "") };
}

/** Where a changed address leads: the same place, another project on the same host, or another host. */
export function addressMove(from: string, to: string): "same" | "project" | "host" {
  if (from.trim() === to.trim()) return "same";
  const [a, b] = [placeOf(from), placeOf(to)];
  if (!a || !b) return "project";
  if (a.ssh !== b.ssh || a.host !== b.host || a.port !== b.port) return "host";
  return a.path === b.path ? "same" : "project";
}

/** The same repository's address for the other kind of access: shown to be checked. What can't be told stays as typed. */
export function addressFor(raw: string, kind: AccessKind): string {
  const place = placeOf(raw);
  if (!place || place.ssh === (kind === "ssh")) return raw;
  // The port of one kind says nothing of the other's.
  return place.ssh ? `https://${place.host}/${place.path.replace(/^[^@]*@/, "")}` : `git@${place.host}:${place.path}`;
}

/** What leaving the address field, or pasting in it, finds: a secret (never kept), a page of a git host, or neither. */
export type ReadAddress = { kind: "secret" } | { kind: "link"; url: string; branch: string | null; branches: string[]; name: string } | null;
export function readAddress(raw: string, access: AccessKind): ReadAddress {
  if (!raw.trim()) return null;
  if (linkCredential(raw)) return { kind: "secret" };
  const link = readRepoLink(raw, access);
  if (!link?.ok) return null;
  return { kind: "link", url: link.url, branch: link.branch, branches: link.branches, name: link.url.replace(/^.*[/:]/, "").replace(/\.git$/, "") };
}

/** What was refused: beside its field, or of the whole form (field null). */
export type Refused = { field: RepoField | null; text: string } | null;

/** The certificate authority of the host: as it is, others pasted, or the public ones again. */
export type CaDraft = { mode: "keep" } | { mode: "paste"; text: string } | { mode: "public" };
/** As the server takes it: nothing said keeps what there is, null is the public authorities; never an empty text. */
export const caOf = (d: CaDraft): string | null | undefined => (d.mode === "public" ? null : d.mode === "paste" ? d.text.trim() || undefined : undefined);

/** The token or password there is must be typed again: it goes to no other host, nor under another authority, by itself; `asked`: the server said so. */
export const asksAgain = (saved: { accessKind: AccessKind } | undefined, now: { kind: AccessKind; move: ReturnType<typeof addressMove>; ca: CaDraft; asked: boolean }): boolean =>
  saved !== undefined && now.kind !== "ssh" && now.kind === saved.accessKind && (now.move === "host" || caOf(now.ca) !== undefined || now.asked);

/** A form as typed. */
export type RepoDraft = { name: string; url: string; branch: string; access: AccessDraft };
/** `dropped`: what was typed to sign in was for another host, or another way in, and isn't there any more. */
type Rebased<T> = { draft: T; dropped: boolean };

/** The host's certificate is vouched for by the same authority. */
const sameTrust = (a: RepositoryView, b: RepositoryView) => JSON.stringify(a.certificates) === JSON.stringify(b.certificates);

/**
 * What was typed in a window opened on `was`, over the repository as it is `now`: a field nobody touched
 * shows what is saved, the others stay. The address and the kind of access go together. A token or a
 * password stays only where its address does, under the same certificate authority: it was typed for that host.
 */
export function rebased(typed: RepoDraft, was: RepositoryView, now: RepositoryView): Rebased<RepoDraft> {
  const untouched = typed.url.trim() === was.url && typed.access.kind === was.accessKind;
  const elsewhere = untouched && (now.accessKind !== was.accessKind || addressMove(was.url, now.url) === "host");
  return {
    draft: {
      name: typed.name.trim() === was.name ? now.name : typed.name,
      branch: typed.branch.trim() === (was.branch ?? "") ? (now.branch ?? "") : typed.branch,
      url: untouched ? now.url : typed.url,
      access: elsewhere ? emptyAccess(now.accessKind) : sameTrust(was, now) ? typed.access : { ...typed.access, secret: "" },
    },
    dropped: (elsewhere || !sameTrust(was, now)) && typed.access.secret !== "",
  };
}

/** The user a new token or password starts from: the one there is ("oauth2" is said for none). */
export const userOf = (r: Pick<RepositoryView, "accessUser">): string => (r.accessUser === null || r.accessUser === "oauth2" ? "" : r.accessUser);
/** The same, of an access being replaced: at the address there is, whatever was typed. A deploy key is sent to nobody, so it stays. */
export function rebasedAccess(typed: AccessDraft, was: RepositoryView, now: RepositoryView): Rebased<AccessDraft> {
  if ((now.accessKind === "ssh") !== (was.accessKind === "ssh")) return { draft: { ...emptyAccess(now.accessKind), user: userOf(now) }, dropped: typed.secret + typed.privateKey !== "" };
  const user = typed.user === userOf(was) ? userOf(now) : typed.user;
  const elsewhere = addressMove(was.url, now.url) === "host" || !sameTrust(was, now);
  return { draft: { ...typed, user, secret: elsewhere ? "" : typed.secret }, dropped: elsewhere && typed.secret !== "" };
}
