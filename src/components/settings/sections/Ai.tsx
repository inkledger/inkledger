import { useState } from "react";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../api/router";
import { AI_FEATURES, PAY_MODES_FOR, POLICY_PAY_MODES, perFeature, type AiFeature, type AiFeatureStatus, type AiPolicyRow, type OllamaProblem, type PlanningTrigger, type PolicyPayMode } from "@contracts/ai";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useAiStatus } from "@/hooks/useAi";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { PlanningRuns, PlanningScopes } from "@/components/settings/sections/AiPlanning";
import { PlanningDatabases } from "@/components/settings/sections/AiData";
import { Budgets, ClaudeForm, MyUsage, OrgKeys, PersonalKey } from "@/components/settings/sections/AiKeys";
import { roleLabel } from "@/components/settings/roleLabel";
import { FormError } from "@/components/auth/AuthShell";
import { ListRow } from "@/components/app/ListRow";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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

type Outputs = inferRouterOutputs<AppRouter>;
type RoleView = Outputs["roles"]["list"][number];
type Person = Outputs["users"]["list"][number];

/**
 * Whether a way of paying runs for a feature in this version: the local model; Claude Code on the
 * person's computer (issue planning); a personal key for everything but issue planning. The others
 * (a key paying for issue planning, which needs the runner) can be granted now and work once it lands.
 */
const operational = (feature: AiFeature, mode: PolicyPayMode): boolean => mode === "localModel" || mode === "localClaude" || (mode === "personal" && feature !== "planning");

/** The chat agent has no provider in this version: "not available yet", not a fault. */
const LATER: readonly AiFeature[] = ["chatAgent"];

/** What a feature runs on for the caller now, in words, or why not with the next step. */
function featureState(feature: AiFeature, state: AiFeatureStatus | undefined, ownKeyAllowed: boolean): string {
  if (!state) return t("settings.ai.unknown");
  // Issue planning says where it runs and who reads the issue then (Claude, outside this network).
  if ("payMode" in state) return feature === "planning" ? t(`settings.ai.planningVia.${state.payMode}`) : t(`settings.ai.via.${state.payMode}`);
  // Nothing serves them in this version: asking an administrator wouldn't help.
  if (LATER.includes(feature)) return t("settings.ai.notYet");
  if (feature === "planning" && (state.refusal === "noDesktop" || state.refusal === "noProvider")) return t(`settings.ai.planningRefusal.${state.refusal}`);
  // What is missing is the person's own key, which they add just below.
  if (state.refusal === "noCredential" && feature !== "planning" && ownKeyAllowed) return t("settings.ai.refusalNoKey");
  return t(`settings.ai.refusal.${state.refusal}`);
}

/** After a change of the switch, a provider or a policy: every place that says what runs asks again. */
function useRefreshAi() {
  const utils = trpc.useUtils();
  return () =>
    void Promise.all([
      utils.ai.status.invalidate(),
      utils.ai.me.get.invalidate(),
      utils.ai.admin.get.invalidate(),
      utils.ai.orgKeys.list.invalidate(),
      utils.auth.me.invalidate(),
      utils.notes.llm.invalidate(),
      utils.ideas.llm.invalidate(),
    ]);
}

/**
 * Settings › AI: the caller's own AI, the server's switch and local model (manageServer), the policies
 * (manageUsers), where issue planning runs and its runs (manageServer).
 */
export default function AiSection() {
  const permissions = useAuth().user?.permissions ?? [];
  const refresh = useRefreshAi();
  const server = permissions.includes("manageServer");
  return (
    <>
      {permissions.includes("useAi") && <MyAi />}
      {server && <ServerAi />}
      {server && <OrgKeys onChanged={refresh} />}
      {server && <ServerBudgets />}
      {permissions.includes("manageUsers") && <Policies />}
      {server && <PlanningScopes />}
      {server && <PlanningDatabases />}
      {server && <PlanningRuns />}
    </>
  );
}

/** "My AI": one plain line per feature, and the opt-out of automatic planning where the policy plans on assignment. */
function MyAi() {
  const status = useAiStatus();
  const me = trpc.ai.me.get.useQuery(undefined, { staleTime: 60_000 });
  const refresh = useRefreshAi();
  const prefs = trpc.ai.me.setPrefs.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.optOutSaved"));
      refresh();
    },
    onError: e => toastError(e),
  });
  const policy = me.data?.policy ?? null;
  const autoPlanning = policy !== null && policy.features.planning.allowed && policy.planningTrigger === "auto";
  const ownKeyAllowed = policy?.modes.includes("personal") ?? false;
  return (
    <SettingsGroup id="ai-me" title={t("settings.ai.meTitle")} description={t("settings.ai.meText")} keywords={t("settings.categories.ai.keywords")}>
      {status.isPending ? (
        <Skeleton className="h-32" />
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.meTitle")}>
          {AI_FEATURES.map(f => (
            <li key={f} className="py-2 text-body-sm [overflow-wrap:anywhere]">
              {t("settings.ai.line", { feature: t(`settings.ai.features.${f}`), state: featureState(f, status.data?.features[f], ownKeyAllowed) })}
            </li>
          ))}
        </ul>
      )}
      {autoPlanning && me.data && (
        <SettingsRow inline label={t("settings.ai.optOut")} hint={t("settings.ai.optOutHint")} className="mt-4 border-t pt-4">
          <Switch
            aria-label={t("settings.ai.optOut")}
            checked={!me.data.autoPlanOptOut}
            disabled={prefs.isPending}
            onCheckedChange={on => prefs.mutate({ autoPlanOptOut: !on })}
          />
        </SettingsRow>
      )}
      {me.data && ownKeyAllowed && <PersonalKey key={me.data.personalKey?.last4 ?? "none"} me={me.data} onChanged={refresh} />}
      {me.data && <MyUsage me={me.data} />}
    </SettingsGroup>
  );
}

const problemText = (kind: OllamaProblem) => t(`settings.ai.testResult.${kind}`);

/** The master switch (asked before it goes off), the local model's settings, and what is in effect. */
function ServerAi() {
  const admin = trpc.ai.admin.get.useQuery();
  const refresh = useRefreshAi();
  const [askingOff, setAskingOff] = useState(false);
  const setSwitch = trpc.ai.admin.setSwitch.useMutation({
    onSuccess: r => {
      toast.success(t(r.enabled ? "settings.ai.switchedOn" : "settings.ai.switchedOff"));
      refresh();
    },
    onError: e => toastError(e),
  });
  return (
    <SettingsGroup id="ai-server" title={t("settings.ai.serverTitle")} description={t("settings.ai.serverText")} keywords={t("settings.categories.ai.keywords")}>
      {admin.isPending ? (
        <Skeleton className="h-32" />
      ) : admin.error ? (
        <ErrorState message={errorText(admin.error)} onRetry={() => void admin.refetch()} />
      ) : (
        <>
          <SettingsRow inline label={t("settings.ai.switch")} hint={t("settings.ai.switchHint")}>
            <Switch
              aria-label={t("settings.ai.switch")}
              checked={admin.data.enabled}
              disabled={setSwitch.isPending}
              onCheckedChange={on => (on ? setSwitch.mutate({ enabled: true }) : setAskingOff(true))}
            />
          </SettingsRow>
          <OllamaForm key={JSON.stringify(admin.data.providers.ollama)} view={admin.data} onSaved={refresh} />
          <ClaudeForm key={JSON.stringify(admin.data.effective.claude)} view={admin.data} onSaved={refresh} />
          <Effective view={admin.data} />
        </>
      )}
      <AlertDialog open={askingOff} onOpenChange={setAskingOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.switchOffTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.switchOffText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => setSwitch.mutate({ enabled: false })}>{t("settings.ai.switchOff")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

type AdminView = Outputs["ai"]["admin"]["get"];

/** A whole http(s) address with no user or password in it (what the server takes). */
const urlOk = (text: string) => {
  try {
    const u = new URL(text);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
};

/** Ollama over the environment: a field left empty keeps the server's own value (its placeholder). */
function OllamaForm({ view, onSaved }: { view: AdminView; onSaved: () => void }) {
  const stored = view.providers.ollama;
  const env = view.effective.ollama;
  const [enabled, setEnabled] = useState(stored.enabled);
  const [url, setUrl] = useState(stored.url ?? "");
  const [model, setModel] = useState(stored.model ?? "");
  const [chatModel, setChatModel] = useState(stored.chatModel ?? "");
  const [urlError, setUrlError] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const trimmed = url.trim();
  const save = trpc.ai.admin.setProviders.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.saved"));
      onSaved();
    },
    onError: e => toastError(e),
  });
  const test = trpc.ai.admin.testOllama.useMutation({
    onSuccess: r => setResult(r.ok ? t("settings.ai.testResult.ok") : problemText(r.kind)),
    onError: e => setResult(errorText(e)),
  });
  /** The address typed, checked here first: refused, it takes the focus with its message. */
  const checkedUrl = (): string | undefined | null => {
    if (!trimmed) return undefined;
    if (urlOk(trimmed)) return trimmed;
    setUrlError(true);
    document.getElementById("ai-ollama-url")?.focus();
    return null;
  };
  const submit = () => {
    const u = checkedUrl();
    if (u === null) return;
    save.mutate({
      ollama: {
        enabled,
        ...(u ? { url: u } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(chatModel.trim() ? { chatModel: chatModel.trim() } : {}),
      },
    });
  };
  const runTest = () => {
    const u = checkedUrl();
    if (u === null) return;
    setResult(null);
    test.mutate(u ? { url: u } : {});
  };
  return (
    <div className="grid gap-3 pt-4">
      <div>
        <h4 className="text-body-sm font-medium">{t("settings.ai.ollamaTitle")}</h4>
        <p className="text-caption text-muted-foreground">{t("settings.ai.ollamaText")}</p>
      </div>
      <SettingsRow inline label={t("settings.ai.ollamaEnabled")}>
        <Switch aria-label={t("settings.ai.ollamaEnabled")} checked={enabled} onCheckedChange={setEnabled} />
      </SettingsRow>
      <div className="grid gap-1.5">
        <Label htmlFor="ai-ollama-url">{t("settings.ai.ollamaUrl")}</Label>
        <Input
          id="ai-ollama-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          value={url}
          placeholder={stored.url ? undefined : (env.url ?? undefined)}
          aria-invalid={urlError}
          aria-describedby={urlError ? "ai-ollama-url-error" : undefined}
          onChange={e => {
            setUrl(e.target.value);
            setUrlError(false);
          }}
        />
        {urlError && (
          <p id="ai-ollama-url-error" className="text-caption text-danger">
            {t("settings.ai.ollamaUrlInvalid")}
          </p>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="grid gap-1.5">
          <Label htmlFor="ai-ollama-model">{t("settings.ai.ollamaModel")}</Label>
          <Input id="ai-ollama-model" autoComplete="off" value={model} placeholder={stored.model ? undefined : env.model} onChange={e => setModel(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="ai-ollama-chat-model">{t("settings.ai.ollamaChatModel")}</Label>
          <Input id="ai-ollama-chat-model" autoComplete="off" value={chatModel} placeholder={stored.chatModel ? undefined : env.chatModel} onChange={e => setChatModel(e.target.value)} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={save.isPending} onClick={submit}>
          {t("settings.ai.save")}
        </Button>
        <Button size="sm" variant="outline" disabled={test.isPending} onClick={runTest}>
          {test.isPending ? t("settings.ai.testing") : t("settings.ai.test")}
        </Button>
      </div>
      <p role="status" className="text-body-sm [overflow-wrap:anywhere]">
        {result}
      </p>
    </div>
  );
}

/** What Claude runs with now, for the "In effect" list. */
const claudeState = (view: AdminView): string =>
  !view.enabled || !view.effective.claude.enabled
    ? t("settings.ai.stateOff")
    : t("settings.ai.claude.state", { model: t(`settings.ai.claude.models.${view.effective.claude.model}`), effort: t(`settings.ai.claude.efforts.${view.effective.claude.effort}`) });

/** The organisation's caps, from the same view as the server's settings. */
function ServerBudgets() {
  const admin = trpc.ai.admin.get.useQuery();
  const refresh = useRefreshAi();
  if (admin.error) return <ErrorState message={errorText(admin.error)} onRetry={() => void admin.refetch()} />;
  if (!admin.data) return <Skeleton className="h-32" />;
  return <Budgets key={JSON.stringify(admin.data.budgets)} view={admin.data} onSaved={refresh} />;
}

/** What the server runs with now: the stored fields over the environment's. */
function Effective({ view }: { view: AdminView }) {
  const o = view.effective.ollama;
  const state = !view.enabled || !o.enabled ? t("settings.ai.stateOff") : o.refusal ? problemText(o.refusal) : t("settings.ai.stateReady");
  const rows: [string, string][] = [
    [t("settings.ai.effectiveUrl"), o.url ?? t("settings.ai.notSet")],
    [t("settings.ai.effectiveModel"), o.model],
    [t("settings.ai.effectiveChatModel"), o.chatModel],
    [t("settings.ai.effectiveState"), state],
    [t("settings.ai.claude.effective"), claudeState(view)],
  ];
  return (
    <div className="mt-4 border-t pt-4">
      <h4 className="mb-2 text-body-sm font-medium">{t("settings.ai.effectiveTitle")}</h4>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A policy in a few words: the features it allows. */
const policySummary = (p: AiPolicyRow | undefined) => {
  const on = p ? AI_FEATURES.filter(f => p.features[f].allowed) : [];
  return on.length ? on.map(f => t(`settings.ai.features.${f}`)).join(", ") : t("settings.ai.nothingAllowed");
};

type Editing = { title: string; target: { roleId: number } | { userId: number } | null; policy: AiPolicyRow | undefined };

/** Policies per role and per person (manageUsers): edited whole, removed with a question first. */
function Policies() {
  const list = trpc.ai.policies.list.useQuery();
  const roles = trpc.roles.list.useQuery(undefined, { staleTime: 60_000 });
  const people = trpc.users.list.useQuery(undefined, { staleTime: 60_000 });
  const utils = trpc.useUtils();
  const refresh = useRefreshAi();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<{ row: AiPolicyRow; name: string } | null>(null);
  const remove = trpc.ai.policies.delete.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.policyRemoved"));
      void utils.ai.policies.list.invalidate();
      refresh();
    },
    onError: e => toastError(e),
  });
  const failed = list.error ?? roles.error ?? people.error;
  const personName = (p: Person) => p.displayName || (p.username ?? "");
  const ownRows = (list.data ?? []).filter(p => p.userId !== null);
  const personOf = (row: AiPolicyRow) => (people.data ?? []).find(p => p.id === row.userId);
  const rowName = (row: AiPolicyRow) => {
    const p = personOf(row);
    return p ? personName(p) : (row.userLabel ?? "");
  };
  const actions = (name: string, onEdit: () => void, row: AiPolicyRow | undefined) => (
    <>
      <Button size="sm" variant="ghost" aria-label={t("settings.ai.editFor", { name })} onClick={onEdit}>
        {t("settings.ai.edit")}
      </Button>
      {row && (
        <Button size="sm" variant="ghost" aria-label={t("settings.ai.removeFor", { name })} disabled={remove.isPending} onClick={() => setRemoving({ row, name })}>
          {t("settings.ai.remove")}
        </Button>
      )}
    </>
  );
  return (
    <SettingsGroup
      id="ai-policies"
      title={t("settings.ai.policiesTitle")}
      description={t("settings.ai.policiesText")}
      keywords={t("settings.categories.ai.keywords")}
      actions={
        <Button size="sm" variant="outline" disabled={!people.data} onClick={() => setEditing({ title: t("settings.ai.newTitle"), target: null, policy: undefined })}>
          {t("settings.ai.addPerson")}
        </Button>
      }
    >
      {failed ? (
        <ErrorState message={errorText(failed)} onRetry={() => void Promise.all([list.refetch(), roles.refetch(), people.refetch()])} />
      ) : !list.data || !roles.data || !people.data ? (
        <Skeleton className="h-32" />
      ) : (
        <div className="grid gap-4">
          <section aria-label={t("settings.ai.roles")}>
            <h4 className="text-body-sm font-medium">{t("settings.ai.roles")}</h4>
            <p className="text-caption text-muted-foreground">{t("settings.ai.ownerDefault")}</p>
            <ul className="hairlines-y">
              {roles.data.map((r: RoleView) => {
                const row = list.data.find(p => p.roleId === r.id);
                const name = roleLabel(r);
                return (
                  <li key={r.id}>
                    <ListRow title={name} meta={policySummary(row)} trail={actions(name, () => setEditing({ title: t("settings.ai.editTitle", { name }), target: { roleId: r.id }, policy: row }), row)} />
                  </li>
                );
              })}
            </ul>
          </section>
          <section aria-label={t("settings.ai.people")}>
            <h4 className="text-body-sm font-medium">{t("settings.ai.people")}</h4>
            {ownRows.length === 0 ? (
              <p className="text-body-sm text-muted-foreground">{t("settings.ai.noPeople")}</p>
            ) : (
              <ul className="hairlines-y">
                {ownRows.map(row => {
                  const name = rowName(row);
                  return (
                    <li key={row.id}>
                      <ListRow
                        title={name}
                        meta={policySummary(row)}
                        trail={actions(name, () => row.userId !== null && setEditing({ title: t("settings.ai.editTitle", { name }), target: { userId: row.userId }, policy: row }), row)}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
      {editing && (
        <PolicyEditor
          editing={editing}
          people={(people.data ?? []).filter(p => !ownRows.some(r => r.userId === p.id))}
          personName={personName}
          onClose={() => setEditing(null)}
          onSaved={() => {
            void utils.ai.policies.list.invalidate();
            refresh();
          }}
        />
      )}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t(removing?.row.userId !== null ? "settings.ai.removePerson" : "settings.ai.removeRole")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate({ id: removing.row.id })}>{t("settings.ai.remove")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

/** Each feature's modes as the policy grants them (a feature not allowed: none). */
const chosenOf = (policy: AiPolicyRow | undefined): Record<AiFeature, PolicyPayMode[]> =>
  perFeature(f => (policy && policy.features[f].allowed ? policy.features[f].modes : []));

/**
 * One policy: per feature, the ways it may run, only those the combination table allows
 * (contracts/ai.ts); a way that doesn't run in this version yet says so. A feature with none is off.
 */
function PolicyEditor({ editing, people, personName, onClose, onSaved }: { editing: Editing; people: Person[]; personName: (p: Person) => string; onClose: () => void; onSaved: () => void }) {
  const [chosen, setChosen] = useState(() => chosenOf(editing.policy));
  const [trigger, setTrigger] = useState<PlanningTrigger>(editing.policy?.planningTrigger ?? "manual");
  const [personId, setPersonId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const upsert = trpc.ai.policies.upsert.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.policySaved"));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    // Refused (an owners' policy changed by someone who isn't an owner, a policy gone): said here, the choices kept.
    onError: e => setError(errorText(e)),
  });
  const target = editing.target ?? (personId ? { userId: Number(personId) } : null);
  const toggle = (feature: AiFeature, mode: PolicyPayMode, on: boolean) => {
    guard.markDirty(true);
    setError(null);
    setChosen(c => ({ ...c, [feature]: on ? POLICY_PAY_MODES.filter(m => m === mode || c[feature].includes(m)) : c[feature].filter(m => m !== mode) }));
  };
  const save = () => {
    if (!target) return;
    upsert.mutate({
      target,
      modes: POLICY_PAY_MODES.filter(m => AI_FEATURES.some(f => chosen[f].includes(m))),
      features: perFeature(f => ({ allowed: chosen[f].length > 0, modes: chosen[f] })),
      planningTrigger: trigger,
      budgets: editing.policy?.budgets ?? null,
    });
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing.title}</DialogTitle>
            <DialogDescription>{t("settings.ai.editText")}</DialogDescription>
          </DialogHeader>
          {editing.target === null && (
            <div className="grid gap-1.5">
              <Label htmlFor="ai-policy-person">{t("settings.ai.person")}</Label>
              <Select
                value={personId}
                onValueChange={v => {
                  guard.markDirty(true);
                  setPersonId(v);
                }}
              >
                <SelectTrigger id="ai-policy-person">
                  <SelectValue placeholder={t("settings.ai.choosePerson")} />
                </SelectTrigger>
                <SelectContent>
                  {people.map(p => (
                    <SelectItem key={p.id} value={String(p.id)}>
                      {personName(p)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="grid gap-4">
            {AI_FEATURES.map(f => (
              <fieldset key={f} className="grid gap-1.5">
                <legend className="mb-1 text-body-sm font-medium">{t(`settings.ai.features.${f}`)}</legend>
                {PAY_MODES_FOR[f].map(m => (
                  <label key={m} className="flex items-start gap-2 text-body-sm">
                    <Checkbox className="icon-first-line" checked={chosen[f].includes(m)} onCheckedChange={on => toggle(f, m, on === true)} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {t(`settings.ai.modeNames.${m}`)}
                      {!operational(f, m) && <span className="block text-caption text-muted-foreground">{t("settings.ai.notOperational")}</span>}
                    </span>
                  </label>
                ))}
                {f === "planning" && (
                  <div className="mt-1 grid gap-1.5">
                    <span className="text-caption text-muted-foreground">{t("settings.ai.trigger")}</span>
                    <SegmentedControl<PlanningTrigger>
                      label={t("settings.ai.trigger")}
                      value={trigger}
                      onChange={v => {
                        guard.markDirty(true);
                        setTrigger(v);
                      }}
                      options={[
                        { value: "manual", label: t("settings.ai.triggerManual") },
                        { value: "auto", label: t("settings.ai.triggerAuto") },
                      ]}
                      className="flex-wrap"
                    />
                  </div>
                )}
              </fieldset>
            ))}
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={!target || upsert.isPending} onClick={save}>
              {t("settings.ai.savePolicy")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
