// Settings › Repository, for administrators: a repository added or changed (its page's link pasted from
// the browser is read as its address and branch), and what reaches it replaced.
import { useState } from "react";
import { toast } from "sonner";
import type { AiRepoProblem } from "@contracts/aiPlanning";
import type { AccessKind, RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { DotNote } from "@/components/app/DotNote";
import { isConflict, repoChanges } from "@/components/settings/repoCopy";
import { addressFor, addressMove, asksAgain, caOf, emptyAccess, fieldOf, keyOf, readAddress, rebased, rebasedAccess, refusedField, userOf, type AccessDraft, type CaDraft, type Refused } from "@/components/settings/repoForm";
import { AccessFields, AccessKindField, CaField, RepoFormField } from "@/components/settings/sections/RepoAccess";
import { RepoChanged, type Changed } from "@/components/settings/sections/RepoChanged";
import { useRepoNow } from "@/hooks/useRepoNow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Answer = { ok: true; id: number; publicKey: string } | { ok: false; problem: AiRepoProblem; link?: { url: string; branches: string[] } };

const problemOf = (problem: AiRepoProblem): Refused => ({ field: fieldOf(problem), text: t(`settings.ai.repos.problem.${problem}`) });

/** The repositories whose deploy key another may use. */
const withKey = (all: readonly RepositoryView[], except?: number) => all.filter(r => r.accessKind === "ssh" && r.id !== except);

/** A new repository, or one's name, address, branch and access. `onSaved`: its public key when a key was just given to it. */
export function RepoForm({ repo: opened, all, now, onClose, onSaved }: { repo?: RepositoryView; all: readonly RepositoryView[]; now: number; onClose: () => void; onSaved: (saved: { id: number; name: string; publicKey: string | null }) => void }) {
  // What this window shows, its mark sent back with the save: never the list behind it, which refreshes itself.
  const [repo, setRepo] = useState(opened);
  const [changed, setChanged] = useState<Changed | null>(null);
  const readNow = useRepoNow();
  const [name, setName] = useState(repo?.name ?? "");
  const [url, setUrl] = useState(repo?.url ?? "");
  const [branch, setBranch] = useState(repo?.branch ?? "");
  // The branches a pasted link can be of, until one is chosen.
  const [branches, setBranches] = useState<string[]>([]);
  const [access, setAccess] = useState<AccessDraft>(emptyAccess(repo?.accessKind ?? "ssh"));
  const [ca, setCa] = useState<CaDraft>({ mode: "keep" });
  // The server asked for the token or the password again.
  const [asked, setAsked] = useState(false);
  const [refused, setRefused] = useState<Refused>(null);
  const guard = useDirtyClose(onClose);
  const touched = () => {
    guard.markDirty(true);
    setRefused(null);
  };
  const typed = <T,>(set: (v: T) => void) => (v: T) => {
    touched();
    set(v);
  };
  const https = access.kind !== "ssh";
  const move = repo ? addressMove(repo.url, url) : "same";
  const again = asksAgain(repo, { kind: access.kind, move, ca, asked });
  const needsAccess = !repo || access.kind !== repo.accessKind || again;
  const loses = repo !== undefined && move !== "same" && repo.readers.roleIds.length + repo.readers.teamIds.length + repo.scopeIds.length > 0;

  /** The address as pasted or left: a page of the git host becomes its address, a secret in it is not kept. Whether it was taken. */
  const readUrl = (raw: string): boolean => {
    const found = readAddress(raw, access.kind);
    if (!found) return false;
    if (found.kind === "secret") {
      guard.markDirty(true);
      setUrl("");
      setRefused(problemOf("linkSecret"));
      return true;
    }
    if (found.url === raw.trim() && found.branch === null && found.branches.length === 0) return false;
    touched();
    setUrl(found.url);
    setBranches(found.branches);
    if (found.branch) setBranch(found.branch);
    else if (found.branches.length) setBranch("");
    if (!name.trim()) setName(found.name);
    return true;
  };
  const pickKind = (kind: AccessKind) => {
    touched();
    setAsked(false);
    setAccess(emptyAccess(kind));
    setUrl(addressFor(url, kind));
  };

  const done = (r: Answer) => {
    if (!r.ok) {
      if (r.link) {
        setUrl(r.link.url);
        setBranches(r.link.branches);
      }
      if (r.problem === "secret") setAsked(true);
      return setRefused(problemOf(r.problem));
    }
    guard.markDirty(false);
    toast.success(t(repo ? "settings.ai.repos.form.saved" : "settings.ai.repos.form.added"));
    onSaved({ id: r.id, name: name.trim(), publicKey: needsAccess && !https ? r.publicKey : null });
  };
  const failed = (e: unknown) => setRefused({ text: errorText(e), field: refusedField(e) ?? (isConflict(e) ? "name" : null) });
  // A conflict is a name already taken, unless the repository isn't the one shown any more: then what was typed stays, over what there is.
  const conflicted = async (e: unknown, was: RepositoryView) => {
    const found = await readNow(was.id);
    if (!found) return setRefused({ field: null, text: t("server.ai.repoGone") });
    if (found.mark === was.mark) return failed(e);
    const { draft, dropped } = rebased({ name, url, branch, access }, was, found);
    setName(draft.name);
    setUrl(draft.url);
    setBranch(draft.branch);
    setAccess(draft.access);
    setAsked(false);
    setRefused(null);
    setRepo(found);
    setChanged({ text: t("settings.ai.repos.form.changed"), changes: repoChanges(was, found), dropped });
  };
  const create = trpc.ai.repos.create.useMutation({ onSuccess: done, onError: failed });
  const update = trpc.ai.repos.update.useMutation({ onSuccess: done, onError: e => (repo && isConflict(e) ? conflicted(e, repo).catch(failed) : failed(e)) });
  const pending = create.isPending || update.isPending;
  const key = keyOf(access);
  const ready = name.trim() !== "" && url.trim() !== "" && branches.length === 0 && (!needsAccess || key !== null);
  const save = () => {
    if (!ready || pending) return;
    const authority = https ? caOf(ca) : undefined;
    const base = { name: name.trim(), url: url.trim(), branch: branch.trim() || null, ...(authority === undefined ? {} : { ca: authority }) };
    if (repo) update.mutate({ id: repo.id, seen: repo.mark, ...base, ...(needsAccess && key ? { key } : {}) });
    else if (key) create.mutate({ ...base, key });
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{repo ? t("settings.ai.repos.form.editTitle", { name: repo.name }) : t("settings.ai.repos.form.newTitle")}</DialogTitle>
            <DialogDescription>{t(repo ? "settings.ai.repos.form.editText" : "settings.ai.repos.form.newText")}</DialogDescription>
          </DialogHeader>
          <form
            className="contents"
            onSubmit={e => {
              e.preventDefault();
              save();
            }}
          >
            <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
              <AccessKindField kind={access.kind} onKind={pickKind} />
              <RepoFormField field="url" label={t("settings.ai.repos.form.url")} hint={t(https ? "settings.ai.repos.form.urlHint.https" : "settings.ai.repos.form.urlHint.ssh")} refused={refused}>
                {d => (
                  <Input
                    {...d}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={500}
                    placeholder={https ? "https://github.com/acme/shop.git" : "git@github.com:acme/shop.git"}
                    value={url}
                    onPaste={e => {
                      const field = e.currentTarget;
                      const whole = field.selectionStart === 0 && field.selectionEnd === field.value.length;
                      if (whole && readUrl(e.clipboardData.getData("text"))) e.preventDefault();
                    }}
                    onBlur={() => readUrl(url)}
                    onChange={e => typed(setUrl)(e.target.value)}
                  />
                )}
              </RepoFormField>
              <RepoFormField field="branch" label={t("settings.ai.repos.form.branch")} hint={branches.length ? t("settings.ai.repos.form.branchAsk") : undefined} refused={refused}>
                {d =>
                  branches.length ? (
                    <Select
                      value=""
                      onValueChange={v => {
                        typed(setBranch)(v);
                        setBranches([]);
                      }}
                    >
                      <SelectTrigger {...d}>
                        <SelectValue placeholder={t("settings.ai.repos.form.branchChoose")} />
                      </SelectTrigger>
                      <SelectContent>
                        {branches.map(b => (
                          <SelectItem key={b} value={b}>
                            {b}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input {...d} autoComplete="off" spellCheck={false} maxLength={200} placeholder={t("settings.ai.repos.form.branchDefault")} value={branch} onChange={e => typed(setBranch)(e.target.value)} />
                  )
                }
              </RepoFormField>
              <RepoFormField field="name" label={t("settings.ai.repos.form.name")} hint={t("settings.ai.repos.form.nameHint")} refused={refused}>
                {d => <Input {...d} autoComplete="off" maxLength={80} value={name} onChange={e => typed(setName)(e.target.value)} />}
              </RepoFormField>
              {again && <DotNote>{t("settings.ai.repos.access.again")}</DotNote>}
              {needsAccess ? (
                <AccessFields draft={access} onDraft={typed(setAccess)} shareable={withKey(all, repo?.id)} refused={refused} />
              ) : (
                <p className="text-caption text-muted-foreground">{t(`settings.ai.repos.access.kept.${access.kind}`)}</p>
              )}
              {https && <CaField draft={ca} onDraft={typed(setCa)} kept={repo?.certificates ?? []} now={now} refused={refused} />}
              {loses && <DotNote>{t("settings.ai.repos.form.moved")}</DotNote>}
              {repo && !https && move === "host" && <DotNote>{t("settings.ai.repos.form.movedHost")}</DotNote>}
            </div>
            <RepoChanged changed={changed} />
            <FormError message={refused?.field === null ? refused.text : null} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => guard.onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={pending || !ready}>
                {t(repo ? "settings.ai.repos.form.save" : "settings.ai.repos.form.add")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What reaches a repository replaced; a key other repositories share is asked about: here, or in all of them. */
export function RotateAccess({ repo: opened, all, onClose, onSaved }: { repo: RepositoryView; all: readonly RepositoryView[]; onClose: () => void; onSaved: (publicKey: string | null) => void }) {
  // As this window shows it: a token typed here is for this host, and goes to no other.
  const [repo, setRepo] = useState(opened);
  const [changed, setChanged] = useState<Changed | null>(null);
  const readNow = useRepoNow();
  const ssh = repo.accessKind === "ssh";
  const [access, setAccess] = useState<AccessDraft>({ ...emptyAccess(repo.accessKind), user: userOf(repo) });
  const [sharedWith, setSharedWith] = useState<{ id: number; name: string }[] | null>(null);
  const [refused, setRefused] = useState<Refused>(null);
  const guard = useDirtyClose(onClose);
  const failed = (e: unknown) => setRefused({ field: refusedField(e), text: errorText(e) });
  const conflicted = async (e: unknown) => {
    const found = await readNow(repo.id);
    if (!found) return setRefused({ field: null, text: t("server.ai.repoGone") });
    // The repository is the one shown: it is who shares its key that changed.
    if (found.mark === repo.mark) return failed(e);
    const { draft, dropped } = rebasedAccess(access, repo, found);
    setAccess(draft);
    setRefused(null);
    setRepo(found);
    setChanged({ text: t("settings.ai.repos.rotate.changed"), changes: repoChanges(repo, found), dropped });
  };
  const rotate = trpc.ai.repos.rotateKey.useMutation({
    onSuccess: r => {
      if (!r.ok) {
        if (r.sharedWith?.length) return setSharedWith(r.sharedWith);
        setSharedWith(null);
        return setRefused(problemOf(r.problem));
      }
      guard.markDirty(false);
      toast.success(t(ssh ? "settings.ai.repos.rotate.done.ssh" : "settings.ai.repos.rotate.done.https"));
      onSaved(ssh ? r.publicKey : null);
    },
    // Who shares the key changed meanwhile: asked again from the start.
    onError: e => {
      setSharedWith(null);
      return isConflict(e) ? conflicted(e).catch(failed) : failed(e);
    },
  });
  const key = keyOf(access);
  const save = (replaceIn?: number[]) => {
    if (key && !rotate.isPending) rotate.mutate({ id: repo.id, seen: repo.mark, key, ...(replaceIn ? { replaceIn } : {}) });
  };
  const change = (d: AccessDraft) => {
    guard.markDirty(true);
    setRefused(null);
    setAccess(d);
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          {sharedWith ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("settings.ai.repos.rotate.sharedTitle")}</DialogTitle>
                <DialogDescription>{t("settings.ai.repos.rotate.sharedText", { name: repo.name })}</DialogDescription>
              </DialogHeader>
              <ul aria-label={t("settings.ai.repos.rotate.sharedList")} className="grid list-disc gap-1 pl-5 text-body-sm">
                {sharedWith.map(r => (
                  <li key={r.id} className="[overflow-wrap:anywhere]">
                    {r.name}
                  </li>
                ))}
              </ul>
              <DialogFooter>
                <Button variant="ghost" disabled={rotate.isPending} onClick={() => setSharedWith(null)}>
                  {t("settings.ai.repos.rotate.back")}
                </Button>
                <Button variant="outline" disabled={rotate.isPending} onClick={() => save([repo.id])}>
                  {t("settings.ai.repos.rotate.here")}
                </Button>
                <Button disabled={rotate.isPending} onClick={() => save([repo.id, ...sharedWith.map(r => r.id)])}>
                  {t("settings.ai.repos.rotate.everywhere", { count: sharedWith.length + 1 })}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form
              className="contents"
              onSubmit={e => {
                e.preventDefault();
                save();
              }}
            >
              <DialogHeader>
                <DialogTitle>{t(ssh ? "settings.ai.repos.rotate.title.ssh" : "settings.ai.repos.rotate.title.https", { name: repo.name })}</DialogTitle>
                <DialogDescription>{t(ssh ? "settings.ai.repos.rotate.text.ssh" : "settings.ai.repos.rotate.text.https")}</DialogDescription>
              </DialogHeader>
              <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
                {!ssh && <AccessKindField kind={access.kind} kinds={["token", "password"]} onKind={kind => change({ ...emptyAccess(kind), user: access.user })} />}
                <AccessFields draft={access} onDraft={change} shareable={withKey(all, repo.id)} refused={refused} />
              </div>
              <RepoChanged changed={changed} />
              <FormError message={refused?.field === null ? refused.text : null} />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => guard.onOpenChange(false)}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" disabled={rotate.isPending || key === null}>
                  {t("settings.ai.repos.rotate.save")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
