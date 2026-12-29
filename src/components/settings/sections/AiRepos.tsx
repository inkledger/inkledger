// Settings › Repository, batch 6 (docs/work/ai-layer.md §4), for administrators: the repositories
// issue planning reads on the server, beside the folders on this computer. Each has an SSH address, a branch and its own deploy key, made here (recommended) or
// pasted; only the public half is ever shown, to be added on the git host as a read-only deploy
// key. The runner pins the host's key and fetches; a project's scope (Settings › AI) says which
// repositories its runs read.
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { AiRepoProblem, AiRepoStatus, AiRepositoryView } from "@contracts/aiPlanning";
import { repoFromLink } from "@contracts/code";
import { formatDate } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { copyText } from "@/lib/issues";
import { t } from "@/i18n";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { FormError } from "@/components/auth/AuthShell";
import type { Tone } from "@/lib/jira";
import { Chip } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { EmptyState, ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { copyMeta } from "@/components/settings/repoCopy";
import { CopiesNote, ReadersDialog } from "@/components/settings/sections/RepoReaders";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type KeySource = "generate" | "paste";
type RepoDialog = { kind: "new" } | { kind: "edit"; repo: AiRepositoryView } | { kind: "rotate"; repo: AiRepositoryView } | { kind: "publicKey"; name: string; publicKey: string; fresh: boolean } | { kind: "hostKey"; repo: AiRepositoryView } | { kind: "readers"; repo: AiRepositoryView };

/** Why a repository failed its last read, as the server records it (never the host's own words). */
const REPO_ERRORS = ["hostKey", "repoAuth", "repoUnreachable", "repoRef"] as const;
type RepoError = (typeof REPO_ERRORS)[number];
const isRepoError = (code: string | null): code is RepoError => (REPO_ERRORS as readonly (string | null)[]).includes(code);

const STATUS_TONE: Readonly<Record<AiRepoStatus, Tone>> = { new: "neutral", ok: "success", failed: "danger", hostKeyChanged: "warning" };

// What a pasted key starts with; spelt in parts (no whole private-key header in the repository).
const KEY_PLACEHOLDER = `-----BEGIN ${["OPENSSH", "PRIVATE", "KEY"].join(" ")}-----`;
const problemText = (p: AiRepoProblem) => t(`settings.ai.repos.problem.${p}`);

export function PlanningRepositories() {
  const list = trpc.ai.repos.list.useQuery(undefined, {
    // A copy being made shows as soon as it is there.
    refetchInterval: q => (q.state.data?.some(r => r.readers.roleIds.length + r.readers.teamIds.length > 0 && r.copy.commit === null && r.copy.error === null) ? 5_000 : false),
  });
  const utils = trpc.useUtils();
  const [dialog, setDialog] = useState<RepoDialog | null>(null);
  const [removing, setRemoving] = useState<AiRepositoryView | null>(null);
  const changed = () => {
    void Promise.all([utils.ai.repos.list.invalidate(), utils.ai.scopes.list.invalidate(), utils.aiPlanning.runs.invalidate(), utils.ai.repos.copies.invalidate()]);
  };
  const test = trpc.ai.repos.test.useMutation({
    onSuccess: r => {
      if (r.ok) toast.success(t("settings.ai.repos.tested", { commit: r.commit.slice(0, 10) }));
      else toast.error(t(`settings.ai.repos.error.${r.code}`));
      changed();
    },
    onError: e => toastError(e),
  });
  const refresh = trpc.ai.repos.refresh.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.repos.reading.asked"));
      changed();
    },
    onError: e => toastError(e),
  });
  const remove = trpc.ai.repos.delete.useMutation({
    onSuccess: r => {
      toast.success(r.stoppedRuns ? t("settings.ai.repos.removedStopped", { count: r.stoppedRuns }) : t("settings.ai.repos.removed"));
      changed();
    },
    onError: e => toastError(e),
  });
  return (
    <SettingsGroup
      id="ai-repos"
      title={t("settings.ai.repos.title")}
      description={t("settings.ai.repos.text")}
      keywords={t("settings.ai.repos.keywords")}
      actions={
        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "new" })}>
          {t("settings.ai.repos.add")}
        </Button>
      }
    >
      <CopiesNote />
      {list.error ? (
        <ErrorState message={errorText(list.error)} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <Skeleton className="h-24" />
      ) : list.data.length === 0 ? (
        <EmptyState title={t("settings.ai.repos.none")} message={t("settings.ai.repos.noneText")} />
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.repos.title")}>
          {list.data.map(r => (
            <li key={r.id}>
              <ListRow
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{r.name}</span>
                    <Chip variant="dot" tone={STATUS_TONE[r.status]}>{t(`settings.ai.repos.status.${r.status}`)}</Chip>
                  </span>
                }
                wrap
                meta={
                  <span className="grid gap-0.5">
                    <span>
                      {[
                        r.url.replace(/^ssh:\/\//, ""),
                        r.branch ?? t("settings.ai.repos.defaultBranch"),
                        t("settings.ai.repos.scopes", { count: r.scopeIds.length }),
                        r.lastFetchAt !== null ? t("settings.ai.repos.fetched", { date: formatDate(r.lastFetchAt, "short") }) : null,
                        r.hostKeyFingerprint === null ? t("settings.ai.repos.hostKeyUnconfirmed") : null,
                        r.status !== "ok" && isRepoError(r.errorCode) ? t(`settings.ai.repos.error.${r.errorCode}`) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    <span>{copyMeta(r)}</span>
                  </span>
                }
                trail={
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="sm" variant="ghost" aria-label={t("settings.ai.repos.manageFor", { name: r.name })}>
                        {t("settings.ai.repos.manage")}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "publicKey", name: r.name, publicKey: r.publicKey, fresh: false })}>{t("settings.ai.repos.showKey")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "hostKey", repo: r })}>{t("settings.ai.repos.hostKey")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "readers", repo: r })}>{t("settings.ai.repos.reading.readers")}</DropdownMenuItem>
                      <DropdownMenuItem disabled={refresh.isPending || r.readers.roleIds.length + r.readers.teamIds.length === 0} onSelect={() => refresh.mutate({ id: r.id })}>
                        {t("settings.ai.repos.reading.refresh")}
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={test.isPending} onSelect={() => test.mutate({ id: r.id })}>
                        {t("settings.ai.repos.test")}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "edit", repo: r })}>{t("settings.ai.repos.edit")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "rotate", repo: r })}>{t("settings.ai.repos.rotate")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setRemoving(r)}>{t("settings.ai.repos.remove")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                }
              />
            </li>
          ))}
        </ul>
      )}
      {dialog?.kind === "new" && <RepoForm onClose={() => setDialog(null)} onSaved={(name, publicKey) => (changed(), setDialog({ kind: "publicKey", name, publicKey, fresh: true }))} />}
      {dialog?.kind === "edit" && <RepoForm repo={dialog.repo} onClose={() => setDialog(null)} onSaved={() => (changed(), setDialog(null))} />}
      {dialog?.kind === "rotate" && <RotateRepoKey repo={dialog.repo} onClose={() => setDialog(null)} onSaved={publicKey => (changed(), setDialog({ kind: "publicKey", name: dialog.repo.name, publicKey, fresh: true }))} />}
      {dialog?.kind === "hostKey" && <HostKeyDialog repo={dialog.repo} onClose={() => setDialog(null)} onPinned={() => (changed(), setDialog(null))} />}
      {dialog?.kind === "readers" && <ReadersDialog repo={dialog.repo} onClose={() => setDialog(null)} onSaved={() => (changed(), setDialog(null))} />}
      {dialog?.kind === "publicKey" && <PublicKeyDialog name={dialog.name} publicKey={dialog.publicKey} fresh={dialog.fresh} onClose={() => setDialog(null)} />}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.repos.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.repos.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate({ id: removing.id })}>{t("settings.ai.repos.removeConfirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

/** Where the key comes from: made here, or a private key pasted (OpenSSH, Ed25519, no passphrase). */
function KeySourceField({ source, onSource, pasted, onPasted }: { source: KeySource; onSource: (s: KeySource) => void; pasted: string; onPasted: (v: string) => void }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <span className="text-body-sm font-medium">{t("settings.ai.repos.keySource")}</span>
      <SegmentedControl<KeySource>
        label={t("settings.ai.repos.keySource")}
        value={source}
        onChange={onSource}
        options={[
          { value: "generate", label: t("settings.ai.repos.keyGenerate") },
          { value: "paste", label: t("settings.ai.repos.keyPaste") },
        ]}
      />
      {source === "paste" ? (
        <>
          <Label htmlFor="ai-repo-private-key" className="mt-1">
            {t("settings.ai.repos.privateKey")}
          </Label>
          <Textarea id="ai-repo-private-key" rows={5} autoComplete="off" spellCheck={false} placeholder={KEY_PLACEHOLDER} value={pasted} onChange={e => onPasted(e.target.value)} />
          <p className="text-caption text-muted-foreground">{t("settings.ai.repos.privateKeyHint")}</p>
        </>
      ) : (
        <p className="text-caption text-muted-foreground">{t("settings.ai.repos.keyGenerateHint")}</p>
      )}
    </div>
  );
}

/** A new repository, or one's name, address and branch. */
function RepoForm({ repo, onClose, onSaved }: { repo?: AiRepositoryView; onClose: () => void; onSaved: (name: string, publicKey: string) => void }) {
  const [name, setName] = useState(repo?.name ?? "");
  const [url, setUrl] = useState(repo?.url ?? "");
  const [branch, setBranch] = useState(repo?.branch ?? "");
  const [source, setSource] = useState<KeySource>("generate");
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const typed = <T,>(set: (v: T) => void) => (v: T) => {
    guard.markDirty(true);
    setError(null);
    set(v);
  };
  // A page copied from the browser: its SSH address and its branch, in view to be checked before saving.
  const typeUrl = (value: string) => {
    const link = repoFromLink(value);
    typed(setUrl)(link?.url ?? value);
    if (link?.branch) setBranch(link.branch);
    if (link && !name.trim()) setName(link.url.replace(/^.*\//, "").replace(/\.git$/, ""));
  };
  const done = (r: { ok: true; publicKey: string; stoppedRuns?: number } | { ok: false; problem: AiRepoProblem }) => {
    if (!r.ok) return setError(problemText(r.problem));
    guard.markDirty(false);
    if (repo) toast.success(r.stoppedRuns ? t("settings.ai.repos.savedStopped", { count: r.stoppedRuns }) : t("settings.ai.repos.saved"));
    else toast.success(t("settings.ai.repos.added"));
    onSaved(name.trim(), r.publicKey);
  };
  const create = trpc.ai.repos.create.useMutation({ onSuccess: done, onError: e => setError(errorText(e)) });
  const update = trpc.ai.repos.update.useMutation({ onSuccess: done, onError: e => setError(errorText(e)) });
  const pending = create.isPending || update.isPending;
  const ready = name.trim() !== "" && url.trim() !== "" && (repo || source === "generate" || pasted.trim() !== "");
  const save = () => {
    const base = { name: name.trim(), url: url.trim(), branch: branch.trim() || null };
    if (repo) update.mutate({ id: repo.id, ...base });
    else create.mutate({ ...base, key: source === "generate" ? { kind: "generate" } : { kind: "paste", privateKey: pasted } });
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{repo ? t("settings.ai.repos.editTitle", { name: repo.name }) : t("settings.ai.repos.newTitle")}</DialogTitle>
            <DialogDescription>{repo ? t("settings.ai.repos.editText") : t("settings.ai.repos.newText")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-repo-name">{t("settings.ai.repos.name")}</Label>
              <Input id="ai-repo-name" autoComplete="off" maxLength={80} value={name} onChange={e => typed(setName)(e.target.value)} />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-repo-url">{t("settings.ai.repos.url")}</Label>
              <Input id="ai-repo-url" autoComplete="off" spellCheck={false} maxLength={500} placeholder="git@github.com:acme/shop.git" value={url} aria-describedby="ai-repo-url-hint" onChange={e => typeUrl(e.target.value)} />
              <p id="ai-repo-url-hint" className="text-caption text-muted-foreground">
                {t("settings.ai.repos.urlHint")}
              </p>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-repo-branch">{t("settings.ai.repos.branch")}</Label>
              <Input id="ai-repo-branch" autoComplete="off" spellCheck={false} maxLength={200} placeholder={t("settings.ai.repos.defaultBranch")} value={branch} onChange={e => typed(setBranch)(e.target.value)} />
            </div>
            {!repo && <KeySourceField source={source} onSource={typed(setSource)} pasted={pasted} onPasted={typed(setPasted)} />}
            {repo && <p className="text-caption text-muted-foreground">{t("settings.ai.repos.editHostHint")}</p>}
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={pending || !ready} onClick={save}>
              {repo ? t("settings.ai.repos.save") : t("settings.ai.repos.addSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RotateRepoKey({ repo, onClose, onSaved }: { repo: AiRepositoryView; onClose: () => void; onSaved: (publicKey: string) => void }) {
  const [source, setSource] = useState<KeySource>("generate");
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const rotate = trpc.ai.repos.rotateKey.useMutation({
    onSuccess: r => {
      if (!r.ok) return setError(problemText(r.problem));
      guard.markDirty(false);
      toast.success(r.stoppedRuns ? t("settings.ai.repos.rotatedStopped", { count: r.stoppedRuns }) : t("settings.ai.repos.rotated"));
      onSaved(r.publicKey);
    },
    onError: e => setError(errorText(e)),
  });
  const typed = <T,>(set: (v: T) => void) => (v: T) => {
    guard.markDirty(true);
    setError(null);
    set(v);
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.repos.rotateTitle", { name: repo.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.repos.rotateText")}</DialogDescription>
          </DialogHeader>
          <KeySourceField source={source} onSource={typed(setSource)} pasted={pasted} onPasted={typed(setPasted)} />
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              disabled={rotate.isPending || (source === "paste" && !pasted.trim())}
              onClick={() => rotate.mutate({ id: repo.id, key: source === "generate" ? { kind: "generate" } : { kind: "paste", privateKey: pasted } })}
            >
              {t("settings.ai.repos.rotateSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The public half, to add on the git host as a read-only deploy key. */
function PublicKeyDialog({ name, publicKey, fresh, onClose }: { name: string; publicKey: string; fresh: boolean; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("settings.ai.repos.keyTitle", { name })}</DialogTitle>
          <DialogDescription>{fresh ? t("settings.ai.repos.keyTextFresh") : t("settings.ai.repos.keyText")}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="ai-repo-public-key">{t("settings.ai.repos.publicKey")}</Label>
          <Textarea id="ai-repo-public-key" readOnly rows={4} className="[overflow-wrap:anywhere]" value={publicKey} onFocus={e => e.currentTarget.select()} />
          <p className="text-caption text-muted-foreground">{t("settings.ai.repos.keyWhere")}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button onClick={() => void copyText(publicKey).then(ok => (ok ? toast.success(t("settings.ai.repos.copied")) : toast.error(t("settings.ai.repos.copyFailed"))))}>{t("settings.ai.repos.copy")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The keys the repository's host shows now (asked through the runner as soon as the dialog opens),
 * each with its fingerprint to compare with the one the git host publishes; the one trusted is
 * pinned, and only that host is ever connected to.
 */
function HostKeyDialog({ repo, onClose, onPinned }: { repo: AiRepositoryView; onClose: () => void; onPinned: () => void }) {
  const ask = trpc.ai.repos.hostKeys.useMutation();
  const pin = trpc.ai.repos.pinHostKey.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.repos.hostKeyConfirmed"));
      onPinned();
    },
    onError: e => toastError(e),
  });
  // Asked once per opening (a development double mount must not ask twice).
  const asked = useRef(false);
  const { mutate } = ask;
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    mutate({ id: repo.id });
  }, [mutate, repo.id]);
  const answer = ask.data;
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("settings.ai.repos.hostKeyTitle", { name: repo.name })}</DialogTitle>
          <DialogDescription>{t("settings.ai.repos.hostKeyText")}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2" aria-busy={ask.isPending}>
          {ask.isPending ? (
            <p role="status" className="text-caption text-muted-foreground">
              {t("settings.ai.repos.hostKeyAsking", { host: repo.host })}
            </p>
          ) : ask.error ? (
            <ErrorState message={errorText(ask.error)} onRetry={() => ask.mutate({ id: repo.id })} />
          ) : answer && !answer.ok ? (
            <FormError message={problemText(answer.problem)} />
          ) : answer && answer.keys.length === 0 ? (
            <ErrorState message={t("settings.ai.repos.hostKeyNone")} onRetry={() => ask.mutate({ id: repo.id })} />
          ) : answer ? (
            <ul className="hairlines-y" aria-label={t("settings.ai.repos.hostKeyList", { host: repo.host })}>
              {answer.keys.map(k => (
                <li key={k.key}>
                  <ListRow
                    wrap
                    title={k.fingerprint}
                    meta={k.key.split(" ")[0]}
                    trail={
                      k.fingerprint === answer.pinned ? (
                        <Chip variant="dot" tone="success">
                          {t("settings.ai.repos.hostKeyPinned")}
                        </Chip>
                      ) : (
                        <Button size="sm" variant="outline" disabled={pin.isPending} aria-label={t("settings.ai.repos.hostKeyTrustFor", { fingerprint: k.fingerprint })} onClick={() => pin.mutate({ id: repo.id, key: k.key })}>
                          {t("settings.ai.repos.hostKeyTrust")}
                        </Button>
                      )
                    }
                  />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
