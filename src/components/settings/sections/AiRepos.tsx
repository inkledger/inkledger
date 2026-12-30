// Settings › Repository, for administrators (docs/work/reference-code.md): the repositories the server
// keeps a copy of, for people's own coding agents. Each says in one word how it stands, in a sentence
// why, and offers the one next step; everything else is in its menu. The list reads itself again.
import { useState } from "react";
import { toast } from "sonner";
import { isCopyError, type CopiesStatus, type RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { ActionRow } from "@/components/app/ActionRow";
import { Chip } from "@/components/app/Chip";
import { EmptyState, ErrorState } from "@/components/app/States";
import { inGb, nextStep, refreshEvery, repoFacts, STATE_TONE, stateSays, type RepoStep } from "@/components/settings/repoCopy";
import { HistoryDialog, HostKeyDialog, PublicKeyDialog, RemoveRepo } from "@/components/settings/sections/RepoDialogs";
import { ExclusionsDialog } from "@/components/settings/sections/RepoExclusions";
import { RepoForm, RotateAccess } from "@/components/settings/sections/RepoForm";
import { RepoProjects } from "@/components/settings/sections/RepoProjects";
import { ReadersDialog } from "@/components/settings/sections/RepoReaders";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

/** What a row's menu or next step opens; the rest is done at once. */
type RepoDialog = "edit" | "rotate" | "publicKey" | "hostKey" | "history" | "readers" | "exclusions" | "remove";
type RepoAction = RepoDialog | "update" | "test";
type Opened = { kind: "new" } | { kind: RepoDialog; repo: RepositoryView } | { kind: "freshKey"; id: number; name: string; publicKey: string } | { kind: "freshHost"; id: number; name: string; host: string };

const STEP_ACTION: Readonly<Record<RepoStep, RepoAction>> = { hostKey: "hostKey", readers: "readers", history: "history", publicKey: "publicKey", access: "rotate", edit: "edit", update: "update" };

/** How long a row goes on saying its branch is being looked at, if nothing new is heard. */
const LOOKING_MS = 90_000;

/** The copies on the server as a whole: what is to be done, or how much room they take. */
export function CopiesNote({ status }: { status: CopiesStatus | undefined }) {
  if (!status) return null;
  const { runner, usedBytes, maxBytes, full } = status;
  if (runner !== "ok") return <p className="mb-3 max-w-prose text-body-sm text-muted-foreground">{t(`settings.ai.repos.copies.${runner}`)}</p>;
  if (usedBytes === null || maxBytes === null) return null;
  return (
    <p className="mb-3 max-w-prose text-caption text-muted-foreground">
      {t("settings.ai.repos.copies.space", { used: inGb(usedBytes), max: inGb(maxBytes) })}
      {full && ` ${t("settings.ai.repos.copies.full")}`}
    </p>
  );
}

/** One repository: its name and state, why, where it is, the next step and the menu of everything else. */
export function RepoRow({ repo, runner, now, looking, onAction }: { repo: RepositoryView; runner: CopiesStatus["runner"]; now: number; /** Asked to be looked at, and not heard of yet */ looking: boolean; onAction: (a: RepoAction) => void }) {
  const step = looking ? null : nextStep(repo, runner);
  const ssh = repo.accessKind === "ssh";
  const open = repo.readers.roleIds.length + repo.readers.teamIds.length > 0;
  const item = (action: RepoAction, label: string, disabled = false) => (
    <DropdownMenuItem disabled={disabled} onSelect={() => onAction(action)}>
      {label}
    </DropdownMenuItem>
  );
  return (
    <ActionRow
      className="items-start py-3 max-sm:grid-cols-1"
      actionsClassName="flex-wrap max-sm:justify-start"
      actions={
        <>
          {step && (
            <Button size="sm" variant="outline" aria-label={t("settings.ai.repos.stepFor", { step: t(`settings.ai.repos.step.${step}`), name: repo.name })} onClick={() => onAction(STEP_ACTION[step])}>
              {t(`settings.ai.repos.step.${step}`)}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" aria-label={t("settings.ai.repos.manageFor", { name: repo.name })}>
                {t("settings.ai.repos.manage")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {item("readers", t("settings.ai.repos.menu.readers"))}
              {item("exclusions", t("settings.ai.repos.menu.exclusions"))}
              <DropdownMenuSeparator />
              {item("update", t("settings.ai.repos.menu.update"), looking || !open)}
              {item("test", t("settings.ai.repos.menu.test"))}
              <DropdownMenuSeparator />
              {item("edit", t("settings.ai.repos.menu.edit"))}
              {ssh && item("publicKey", t("settings.ai.repos.menu.publicKey"))}
              {ssh && item("hostKey", t("settings.ai.repos.menu.hostKey"))}
              {item("rotate", t(`settings.ai.repos.menu.rotate.${repo.accessKind}`))}
              <DropdownMenuSeparator />
              {item("remove", t("settings.ai.repos.menu.remove"))}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-body-sm font-medium">{repo.name}</span>
        <Chip variant="dot" tone={STATE_TONE[repo.state]}>
          {t(`settings.ai.repos.state.${repo.state}`)}
        </Chip>
      </div>
      <p role={looking ? "status" : undefined} className="mt-0.5 text-body-sm">
        {looking ? t("settings.ai.repos.says.looking") : stateSays(repo, runner)}
      </p>
      <p className="mt-0.5 text-caption text-muted-foreground">{repoFacts(repo, now)}</p>
    </ActionRow>
  );
}

const saysNow = (r: RepositoryView) => JSON.stringify([r.state, r.copy]);

export function PlanningRepositories() {
  const utils = trpc.useUtils();
  const [opened, setOpened] = useState<Opened | null>(null);
  // Asked for by hand: until its row says something newer, or for a minute and a half.
  const [asked, setAsked] = useState<{ id: number; was: string; until: number } | null>(null);
  const isLooking = (list: readonly RepositoryView[] | undefined, at: number) => asked !== null && at < asked.until && list?.some(r => r.id === asked.id && saysNow(r) === asked.was) === true;
  const list = trpc.ai.repos.list.useQuery(undefined, { refetchInterval: q => refreshEvery(q.state.data, isLooking(q.state.data, q.state.dataUpdatedAt)) });
  const copies = trpc.ai.repos.copies.useQuery(undefined, { refetchInterval: 30_000 });
  const changed = () => void Promise.all([utils.ai.repos.list.invalidate(), utils.ai.scopes.list.invalidate(), utils.ai.repos.copies.invalidate()]);
  const close = () => setOpened(null);
  const saved = () => {
    changed();
    close();
  };
  /** A key just given to a repository: its public half, to add on the git host. */
  const showKey = (s: { id: number; name: string; publicKey: string | null }) => {
    changed();
    setOpened(s.publicKey ? { kind: "freshKey", id: s.id, name: s.name, publicKey: s.publicKey } : null);
  };
  const test = trpc.ai.repos.test.useMutation({
    onSuccess: r => {
      if (r.ok) toast.success(t("settings.ai.repos.tested", { commit: r.commit.slice(0, 10) }));
      else toast.error(t("settings.ai.repos.testFailed", { why: isCopyError(r.code) ? t(`settings.ai.repos.fault.${r.code}`) : "" }));
      changed();
    },
    onError: e => toastError(e),
  });
  const refresh = trpc.ai.repos.refresh.useMutation({
    onSuccess: changed,
    onError: e => {
      setAsked(null);
      toastError(e);
    },
  });
  const act = (repo: RepositoryView, action: RepoAction) => {
    if (action === "test") return test.mutate({ id: repo.id });
    if (action !== "update") return setOpened({ kind: action, repo });
    setAsked({ id: repo.id, was: saysNow(repo), until: list.dataUpdatedAt + LOOKING_MS });
    refresh.mutate({ id: repo.id });
  };
  const all = list.data ?? [];
  const runner = copies.data?.runner ?? "ok";
  // After a key just made: its host's own, when it is still to be trusted and there is a runner to ask it.
  const fresh = opened?.kind === "freshKey" && runner === "ok" ? all.find(r => r.id === opened.id && r.hostKeyFingerprint === null) : undefined;
  return (
    <>
      <SettingsGroup
        id="ai-repos"
        title={t("settings.ai.repos.title")}
        description={t("settings.ai.repos.text")}
        keywords={t("settings.ai.repos.keywords")}
        actions={
          <Button size="sm" variant="outline" disabled={!list.data} onClick={() => setOpened({ kind: "new" })}>
            {t("settings.ai.repos.add")}
          </Button>
        }
      >
        <CopiesNote status={copies.data} />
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
                <RepoRow repo={r} runner={runner} now={list.dataUpdatedAt} looking={asked?.id === r.id && isLooking(list.data, list.dataUpdatedAt)} onAction={a => act(r, a)} />
              </li>
            ))}
          </ul>
        )}
      </SettingsGroup>
      {all.length > 0 && <RepoProjects repos={all} onChanged={changed} />}
      {opened?.kind === "new" && <RepoForm all={all} now={list.dataUpdatedAt} onClose={close} onSaved={showKey} />}
      {opened?.kind === "edit" && <RepoForm repo={opened.repo} all={all} now={list.dataUpdatedAt} onClose={close} onSaved={showKey} />}
      {opened?.kind === "rotate" && <RotateAccess repo={opened.repo} all={all} onClose={close} onSaved={publicKey => showKey({ id: opened.repo.id, name: opened.repo.name, publicKey })} />}
      {opened?.kind === "publicKey" && <PublicKeyDialog name={opened.repo.name} publicKey={opened.repo.publicKey} fresh={false} onClose={close} />}
      {opened?.kind === "freshKey" && <PublicKeyDialog name={opened.name} publicKey={opened.publicKey} fresh onClose={close} onNext={fresh && (() => setOpened({ kind: "freshHost", id: fresh.id, name: fresh.name, host: fresh.host }))} />}
      {opened?.kind === "hostKey" && <HostKeyDialog repo={opened.repo} onClose={close} onPinned={saved} />}
      {opened?.kind === "freshHost" && <HostKeyDialog repo={opened} onClose={close} onPinned={saved} />}
      {opened?.kind === "history" && <HistoryDialog repo={opened.repo} commit={copies.data?.otherHistory.find(h => h.id === opened.repo.id)?.commit ?? null} onClose={close} onSaved={saved} />}
      {opened?.kind === "readers" && <ReadersDialog repo={opened.repo} onClose={close} onSaved={saved} />}
      {opened?.kind === "exclusions" && <ExclusionsDialog repo={opened.repo} onClose={close} onSaved={saved} />}
      {opened?.kind === "remove" && <RemoveRepo repo={opened.repo} onClose={close} onRemoved={saved} />}
    </>
  );
}
