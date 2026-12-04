// Settings › AI, batch 5 (docs/work/ai-layer.md §3): Claude as a provider (on, model, effort), the
// caller's own API key and what they used this month, the organisation's keys (issue planning
// only: named, capped, assigned one per person) and the organisation's caps. A key is typed once,
// tried by the server before it is kept, and never shown again: only its last four characters.
import { useState } from "react";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../api/router";
import { AI_BUDGET_CAPS, CLAUDE_EFFORTS, CLAUDE_MODELS, type AiBudgetCap, type AiKeyProblem, type ClaudeEffort, type ClaudeModel } from "@contracts/ai";
import { numberFormat } from "@contracts/i18n";
import { formatDate } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { FormError } from "@/components/auth/AuthShell";
import { ActionRow } from "@/components/app/ActionRow";
import { Chip } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { EmptyState, ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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

type Outputs = inferRouterOutputs<AppRouter>;
type AdminView = Outputs["ai"]["admin"]["get"];
type Me = Outputs["ai"]["me"]["get"];
type OrgKey = Outputs["ai"]["orgKeys"]["list"][number];
type Person = Outputs["users"]["list"][number];

/** Tokens, as the reader's language writes numbers. */
const tokens = (n: number) => numberFormat({ maximumFractionDigits: 0 }).format(n);
const problemText = (kind: AiKeyProblem) => t(`settings.ai.key.problem.${kind}`);
const personName = (p: Person) => p.displayName || (p.username ?? "");

/** Claude through the API: on or off for everyone, which model and how hard it thinks. */
export function ClaudeForm({ view, onSaved }: { view: AdminView; onSaved: () => void }) {
  const current = view.effective.claude;
  const [enabled, setEnabled] = useState(current.enabled);
  const [model, setModel] = useState<ClaudeModel>(current.model);
  const [effort, setEffort] = useState<ClaudeEffort>(current.effort);
  const save = trpc.ai.admin.setProviders.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.claude.saved"));
      onSaved();
    },
    onError: e => toastError(e),
  });
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3 border-t pt-4">
      <div>
        <h4 className="text-body-sm font-medium">{t("settings.ai.claude.title")}</h4>
        <p className="text-caption text-muted-foreground">{t("settings.ai.claude.text")}</p>
      </div>
      <SettingsRow inline label={t("settings.ai.claude.enabled")} hint={t("settings.ai.claude.enabledHint")}>
        <Switch aria-label={t("settings.ai.claude.enabled")} checked={enabled} onCheckedChange={setEnabled} />
      </SettingsRow>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="ai-claude-model">{t("settings.ai.claude.model")}</Label>
          <Select value={model} onValueChange={v => setModel(v as ClaudeModel)}>
            <SelectTrigger id="ai-claude-model">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLAUDE_MODELS.map(m => (
                <SelectItem key={m} value={m}>
                  {t(`settings.ai.claude.models.${m}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="ai-claude-effort">{t("settings.ai.claude.effort")}</Label>
          <Select value={effort} onValueChange={v => setEffort(v as ClaudeEffort)}>
            <SelectTrigger id="ai-claude-effort">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLAUDE_EFFORTS.map(e => (
                <SelectItem key={e} value={e}>
                  {t(`settings.ai.claude.efforts.${e}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p className="text-caption text-muted-foreground">{t("settings.ai.claude.effortHint")}</p>
      <div>
        <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ ollama: view.providers.ollama, claude: { enabled, model, effort } })}>
          {t("settings.ai.save")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The caller's own Claude API key: typed once, tried and kept by the server, then shown as its
 * last four characters with when it last answered; replaced or removed (asked first).
 */
export function PersonalKey({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const kept = me.personalKey;
  const [typing, setTyping] = useState(kept === null);
  const [key, setKey] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const save = trpc.ai.me.setKey.useMutation({
    onSuccess: r => {
      if (!r.ok) return setResult(problemText(r.kind));
      setKey("");
      setResult(null);
      setTyping(false);
      toast.success(t("settings.ai.key.saved"));
      onChanged();
    },
    // Refused (Claude off, a policy without it): said here, the key kept in the field.
    onError: e => setResult(errorText(e)),
  });
  const remove = trpc.ai.me.removeKey.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.key.removed"));
      setTyping(true);
      onChanged();
    },
    onError: e => toastError(e),
  });
  const submit = () => {
    if (key.trim().length < 20) return setResult(t("settings.ai.key.tooShort"));
    setResult(null);
    save.mutate({ key: key.trim() });
  };
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3 border-t pt-4">
      <div>
        <h4 className="text-body-sm font-medium">{t("settings.ai.key.title")}</h4>
        <p className="text-caption text-muted-foreground">{t("settings.ai.key.text")}</p>
      </div>
      {kept && !typing ? (
        <ActionRow
          actions={
            <>
              <Button size="sm" variant="outline" onClick={() => setTyping(true)}>
                {t("settings.ai.key.replace")}
              </Button>
              <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => setRemoving(true)}>
                {t("settings.ai.key.remove")}
              </Button>
            </>
          }
        >
          <p className="text-body-sm [overflow-wrap:anywhere]">{t("settings.ai.key.kept", { last4: kept.last4 })}</p>
          {kept.verifiedAt !== null && <p className="text-caption text-muted-foreground">{t("settings.ai.key.verified", { date: formatDate(kept.verifiedAt, "short") })}</p>}
        </ActionRow>
      ) : (
        <form
          className="grid grid-cols-[minmax(0,1fr)] gap-1.5"
          onSubmit={e => {
            e.preventDefault();
            submit();
          }}
        >
          <Label htmlFor="ai-personal-key">{t("settings.ai.key.label")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="ai-personal-key"
              className="min-w-0 flex-1 basis-56"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              placeholder="sk-ant-…"
              aria-describedby="ai-personal-key-result"
              onChange={e => {
                setKey(e.target.value);
                setResult(null);
              }}
            />
            <Button size="sm" type="submit" disabled={save.isPending || !key.trim()}>
              {save.isPending ? t("settings.ai.testing") : t("settings.ai.key.save")}
            </Button>
            {kept && (
              <Button size="sm" variant="ghost" type="button" onClick={() => (setTyping(false), setKey(""), setResult(null))}>
                {t("common.cancel")}
              </Button>
            )}
          </div>
        </form>
      )}
      <p id="ai-personal-key-result" role="status" className="text-body-sm [overflow-wrap:anywhere]">
        {result}
      </p>
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.key.removeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.key.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => remove.mutate()}>{t("settings.ai.key.remove")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Who pays for the caller's issue planning, and what they used this month, by who paid. */
export function MyUsage({ me }: { me: Me }) {
  const { usage, orgKey } = me;
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-1 border-t pt-4 text-body-sm">
      {orgKey && <p className="[overflow-wrap:anywhere]">{t(orgKey.disabled ? "settings.ai.orgKey.lineOff" : "settings.ai.orgKey.line", { name: orgKey.name })}</p>}
      {usage.runs === 0 ? (
        <p className="text-muted-foreground">{t("settings.ai.usage.none")}</p>
      ) : (
        <>
          <p>{t("settings.ai.usage.line", { count: usage.runs, units: tokens(usage.byPayer.reduce((n, p) => n + p.units, 0)) })}</p>
          <ul className="text-caption text-muted-foreground" aria-label={t("settings.ai.usage.byTitle")}>
            {usage.byPayer.map(p => (
              <li key={p.paidBy}>{t("settings.ai.usage.by", { payer: t(`settings.ai.usage.payer.${p.paidBy}`), count: p.runs, units: tokens(p.units) })}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

type KeyDialog = { kind: "new" } | { kind: "rotate"; key: OrgKey } | { kind: "edit"; key: OrgKey } | { kind: "assign"; key: OrgKey };

/** The organisation's keys (manageServer): issue planning only, each for the people assigned to it. */
export function OrgKeys({ onChanged }: { onChanged: () => void }) {
  const list = trpc.ai.orgKeys.list.useQuery();
  const people = trpc.users.list.useQuery(undefined, { staleTime: 60_000 });
  const utils = trpc.useUtils();
  const [dialog, setDialog] = useState<KeyDialog | null>(null);
  const [removing, setRemoving] = useState<OrgKey | null>(null);
  const changed = () => {
    void utils.ai.orgKeys.list.invalidate();
    onChanged();
  };
  const test = trpc.ai.orgKeys.test.useMutation({
    onSuccess: (r, input) => {
      const name = list.data?.find(k => k.id === input.id)?.name ?? "";
      if (r.ok) toast.success(t("settings.ai.orgKeys.tested", { name }));
      else toast.error(t("settings.ai.orgKeys.testFailed", { name, problem: problemText(r.kind) }));
      void utils.ai.orgKeys.list.invalidate();
    },
    onError: e => toastError(e),
  });
  const remove = trpc.ai.orgKeys.delete.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.orgKeys.removed"));
      changed();
    },
    onError: e => toastError(e),
  });
  const failed = list.error ?? people.error;
  return (
    <SettingsGroup
      id="ai-org-keys"
      title={t("settings.ai.orgKeys.title")}
      description={t("settings.ai.orgKeys.text")}
      keywords={t("settings.ai.orgKeys.keywords")}
      actions={
        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "new" })}>
          {t("settings.ai.orgKeys.add")}
        </Button>
      }
    >
      {failed ? (
        <ErrorState message={errorText(failed)} onRetry={() => void Promise.all([list.refetch(), people.refetch()])} />
      ) : !list.data ? (
        <Skeleton className="h-24" />
      ) : list.data.length === 0 ? (
        <EmptyState title={t("settings.ai.orgKeys.none")} message={t("settings.ai.orgKeys.noneText")} />
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.orgKeys.title")}>
          {list.data.map(k => (
            <li key={k.id}>
              <ListRow
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{k.name}</span>
                    {k.disabled && <Chip tone="warning">{t("settings.ai.orgKeys.off")}</Chip>}
                  </span>
                }
                meta={t("settings.ai.orgKeys.meta", {
                  last4: k.last4,
                  people: t("settings.ai.orgKeys.people", { count: k.users.length }),
                  used: k.monthlyUnitCap === null ? t("settings.ai.orgKeys.used", { units: tokens(k.monthUnits) }) : t("settings.ai.orgKeys.usedOf", { units: tokens(k.monthUnits), cap: tokens(k.monthlyUnitCap) }),
                })}
                trail={
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="sm" variant="ghost" aria-label={t("settings.ai.orgKeys.manageFor", { name: k.name })}>
                        {t("settings.ai.orgKeys.manage")}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem disabled={test.isPending} onSelect={() => test.mutate({ id: k.id })}>
                        {t("settings.ai.orgKeys.test")}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "assign", key: k })}>{t("settings.ai.orgKeys.assign")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "edit", key: k })}>{t("settings.ai.orgKeys.edit")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setDialog({ kind: "rotate", key: k })}>{t("settings.ai.orgKeys.rotate")}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setRemoving(k)}>{t("settings.ai.orgKeys.remove")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                }
              />
            </li>
          ))}
        </ul>
      )}
      {dialog?.kind === "new" && <NewKeyDialog onClose={() => setDialog(null)} onSaved={changed} />}
      {dialog?.kind === "rotate" && <RotateKeyDialog orgKey={dialog.key} onClose={() => setDialog(null)} onSaved={changed} />}
      {dialog?.kind === "edit" && <EditKeyDialog orgKey={dialog.key} onClose={() => setDialog(null)} onSaved={changed} />}
      {dialog?.kind === "assign" && <AssignKeyDialog orgKey={dialog.key} people={people.data ?? []} keys={list.data ?? []} onClose={() => setDialog(null)} onSaved={changed} />}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.orgKeys.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.orgKeys.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate({ id: removing.id })}>{t("settings.ai.orgKeys.removeConfirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

/** A cap typed as a whole number of tokens; empty is none. Not a number: undefined. */
function capOf(text: string): number | null | undefined {
  const s = text.replace(/[\s.,']/g, "");
  if (!s) return null;
  return /^\d{1,13}$/.test(s) && Number(s) > 0 ? Number(s) : undefined;
}

function KeyField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <Label htmlFor={id}>{t("settings.ai.orgKeys.key")}</Label>
      <Input id={id} type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-…" value={value} onChange={e => onChange(e.target.value)} />
      <p className="text-caption text-muted-foreground">{t("settings.ai.orgKeys.keyHint")}</p>
    </div>
  );
}

function CapField({ id, value, onChange, invalid }: { id: string; value: string; onChange: (v: string) => void; invalid: boolean }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <Label htmlFor={id}>{t("settings.ai.orgKeys.cap")}</Label>
      <Input id={id} inputMode="numeric" autoComplete="off" placeholder={t("settings.ai.budgets.none")} value={value} aria-invalid={invalid} onChange={e => onChange(e.target.value)} />
      <p className="text-caption text-muted-foreground">{t("settings.ai.orgKeys.capHint")}</p>
    </div>
  );
}

function NewKeyDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [cap, setCap] = useState("");
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const create = trpc.ai.orgKeys.create.useMutation({
    onSuccess: r => {
      if (!r.ok) return setError(problemText(r.kind));
      toast.success(t("settings.ai.orgKeys.added"));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    onError: e => setError(errorText(e)),
  });
  const capValue = capOf(cap);
  const typed = (set: (v: string) => void) => (v: string) => {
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
            <DialogTitle>{t("settings.ai.orgKeys.newTitle")}</DialogTitle>
            <DialogDescription>{t("settings.ai.orgKeys.newText")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-org-key-name">{t("settings.ai.orgKeys.name")}</Label>
              <Input id="ai-org-key-name" autoComplete="off" maxLength={80} value={name} onChange={e => typed(setName)(e.target.value)} />
            </div>
            <KeyField id="ai-org-key-key" value={key} onChange={typed(setKey)} />
            <CapField id="ai-org-key-cap" value={cap} onChange={typed(setCap)} invalid={capValue === undefined} />
          </div>
          <FormError message={error ?? (capValue === undefined ? t("settings.ai.budgets.invalid") : null)} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={create.isPending || !name.trim() || key.trim().length < 20 || capValue === undefined} onClick={() => capValue !== undefined && create.mutate({ name: name.trim(), key: key.trim(), monthlyUnitCap: capValue })}>
              {create.isPending ? t("settings.ai.testing") : t("settings.ai.orgKeys.addSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RotateKeyDialog({ orgKey, onClose, onSaved }: { orgKey: OrgKey; onClose: () => void; onSaved: () => void }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const rotate = trpc.ai.orgKeys.rotate.useMutation({
    onSuccess: r => {
      if (!r.ok) return setError(problemText(r.kind));
      toast.success(t("settings.ai.orgKeys.rotated", { count: r.stoppedRuns }));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    onError: e => setError(errorText(e)),
  });
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("settings.ai.orgKeys.rotateTitle", { name: orgKey.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.orgKeys.rotateText", { last4: orgKey.last4 })}</DialogDescription>
          </DialogHeader>
          <KeyField
            id="ai-org-key-rotate"
            value={key}
            onChange={v => {
              guard.markDirty(true);
              setError(null);
              setKey(v);
            }}
          />
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={rotate.isPending || key.trim().length < 20} onClick={() => rotate.mutate({ id: orgKey.id, key: key.trim() })}>
              {rotate.isPending ? t("settings.ai.testing") : t("settings.ai.orgKeys.rotateSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function EditKeyDialog({ orgKey, onClose, onSaved }: { orgKey: OrgKey; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(orgKey.name);
  const [cap, setCap] = useState(orgKey.monthlyUnitCap === null ? "" : String(orgKey.monthlyUnitCap));
  const [disabled, setDisabled] = useState(orgKey.disabled);
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const update = trpc.ai.orgKeys.update.useMutation({
    onSuccess: r => {
      toast.success(r.stoppedRuns ? t("settings.ai.orgKeys.savedStopped", { count: r.stoppedRuns }) : t("settings.ai.orgKeys.saved"));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    onError: e => setError(errorText(e)),
  });
  const capValue = capOf(cap);
  const dirty = () => {
    guard.markDirty(true);
    setError(null);
  };
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.orgKeys.editTitle", { name: orgKey.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.orgKeys.editText")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-org-key-edit-name">{t("settings.ai.orgKeys.name")}</Label>
              <Input id="ai-org-key-edit-name" autoComplete="off" maxLength={80} value={name} onChange={e => (dirty(), setName(e.target.value))} />
            </div>
            <CapField id="ai-org-key-edit-cap" value={cap} onChange={v => (dirty(), setCap(v))} invalid={capValue === undefined} />
            <SettingsRow inline label={t("settings.ai.orgKeys.disabled")} hint={t("settings.ai.orgKeys.disabledHint")}>
              <Switch aria-label={t("settings.ai.orgKeys.disabled")} checked={disabled} onCheckedChange={on => (dirty(), setDisabled(on))} />
            </SettingsRow>
          </div>
          <FormError message={error ?? (capValue === undefined ? t("settings.ai.budgets.invalid") : null)} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={update.isPending || !name.trim() || capValue === undefined} onClick={() => capValue !== undefined && update.mutate({ id: orgKey.id, name: name.trim(), monthlyUnitCap: capValue, disabled })}>
              {t("settings.ai.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Who a key pays for, chosen whole; someone on another key is moved here (said beside their name). */
function AssignKeyDialog({ orgKey, people, keys, onClose, onSaved }: { orgKey: OrgKey; people: Person[]; keys: OrgKey[]; onClose: () => void; onSaved: () => void }) {
  const [chosen, setChosen] = useState<number[]>(() => orgKey.users.map(u => u.id));
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const assign = trpc.ai.orgKeys.assign.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.orgKeys.assigned"));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    onError: e => setError(errorText(e)),
  });
  const otherKeyOf = (id: number) => keys.find(k => k.id !== orgKey.id && k.users.some(u => u.id === id));
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.orgKeys.assignTitle", { name: orgKey.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.orgKeys.assignText")}</DialogDescription>
          </DialogHeader>
          {people.length === 0 ? (
            <p className="text-body-sm text-muted-foreground">{t("settings.ai.orgKeys.noPeople")}</p>
          ) : (
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5" aria-label={t("settings.ai.orgKeys.assignTitle", { name: orgKey.name })}>
              {people.map(p => {
                const other = otherKeyOf(p.id);
                return (
                  <li key={p.id}>
                    <label className="flex items-start gap-2 text-body-sm">
                      <Checkbox
                        className="icon-first-line"
                        checked={chosen.includes(p.id)}
                        onCheckedChange={on => {
                          guard.markDirty(true);
                          setError(null);
                          setChosen(c => (on === true ? [...c, p.id] : c.filter(id => id !== p.id)));
                        }}
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {personName(p)}
                        {other && !chosen.includes(p.id) && <span className="block text-caption text-muted-foreground">{t("settings.ai.orgKeys.onOther", { name: other.name })}</span>}
                        {other && chosen.includes(p.id) && <span className="block text-caption text-muted-foreground">{t("settings.ai.orgKeys.movesHere", { name: other.name })}</span>}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={assign.isPending} onClick={() => assign.mutate({ id: orgKey.id, userIds: chosen })}>
              {t("settings.ai.orgKeys.assignSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The organisation's caps (manageServer): an empty field is no cap; a policy may only lower a person's. */
export function Budgets({ view, onSaved }: { view: AdminView; onSaved: () => void }) {
  const [values, setValues] = useState<Record<AiBudgetCap, string>>(() => {
    const out = {} as Record<AiBudgetCap, string>;
    for (const c of AI_BUDGET_CAPS) out[c] = view.budgets[c] === null ? "" : String(view.budgets[c]);
    return out;
  });
  const save = trpc.ai.admin.setBudgets.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.budgets.saved"));
      onSaved();
    },
    onError: e => toastError(e),
  });
  const parsed = AI_BUDGET_CAPS.map(c => [c, capOf(values[c])] as const);
  const bad = parsed.filter(([, v]) => v === undefined).map(([c]) => c);
  const submit = () => {
    if (bad.length) return document.getElementById(`ai-budget-${bad[0]}`)?.focus();
    const out = {} as Record<AiBudgetCap, number | null>;
    for (const [c, v] of parsed) out[c] = v ?? null;
    save.mutate(out);
  };
  return (
    <SettingsGroup id="ai-budgets" title={t("settings.ai.budgets.title")} description={t("settings.ai.budgets.text")} keywords={t("settings.ai.budgets.keywords")}>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
        <p className="text-body-sm [overflow-wrap:anywhere]">{t("settings.ai.budgets.orgMonth", { units: tokens(view.orgMonthUnits) })}</p>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          {AI_BUDGET_CAPS.map(c => (
            <div key={c} className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor={`ai-budget-${c}`}>{t(`settings.ai.budgets.caps.${c}`)}</Label>
              <Input
                id={`ai-budget-${c}`}
                inputMode="numeric"
                autoComplete="off"
                placeholder={t("settings.ai.budgets.none")}
                value={values[c]}
                aria-invalid={bad.includes(c)}
                aria-describedby={bad.includes(c) ? `ai-budget-${c}-error` : undefined}
                onChange={e => setValues(v => ({ ...v, [c]: e.target.value }))}
              />
              {bad.includes(c) && (
                <p id={`ai-budget-${c}-error`} className="text-caption text-danger">
                  {t("settings.ai.budgets.invalid")}
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="text-caption text-muted-foreground">{t("settings.ai.budgets.hint")}</p>
        <div>
          <Button size="sm" disabled={save.isPending} onClick={submit}>
            {t("settings.ai.save")}
          </Button>
        </div>
      </div>
    </SettingsGroup>
  );
}
