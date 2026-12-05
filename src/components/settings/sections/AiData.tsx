// Settings › AI, batch 7 (docs/work/ai-layer.md §4), for administrators: the databases issue
// planning may read on the server. Each is a Postgres reached as a role made for it; Check the role
// connects as that role and says what it may do beyond reading (its grants are what keeps runs
// read-only: the lists only shape what a run is shown). Rows stay off unless turned on, and then
// every table not shown and every masked column must be unreadable by the role. A project's scope
// (above) says which databases its runs read.
import { useState } from "react";
import { toast } from "sonner";
import { DATA_ERRORS, isColumnPattern, isTablePattern, ROW_CAP_MAX, ROWS_FINDINGS, STATEMENT_TIMEOUT_MAX_MS, type AiDataError, type AiDataFinding, type AiDataProblem, type AiDataSourceView, type AiDataStatus, type AiSslMode } from "@contracts/aiData";
import { formatDate } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { FormError } from "@/components/auth/AuthShell";
import type { Tone } from "@/lib/jira";
import { Chip } from "@/components/app/Chip";
import { CopyButton } from "@/components/app/CopyButton";
import { Disclosure } from "@/components/app/Disclosure";
import { ListRow } from "@/components/app/ListRow";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { EmptyState, ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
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

const STATUS_TONE: Readonly<Record<AiDataStatus, Tone>> = { new: "neutral", ok: "success", unsafe: "danger", failed: "warning" };
const isDataError = (c: string | null): c is AiDataError => (DATA_ERRORS as readonly (string | null)[]).includes(c);
const isRowsFinding = (f: AiDataFinding) => (ROWS_FINDINGS as readonly string[]).includes(f.code);

type DataDialog = { kind: "new" } | { kind: "edit"; source: AiDataSourceView } | { kind: "report"; id: number };

export function PlanningDatabases() {
  const list = trpc.ai.dataSources.list.useQuery();
  const utils = trpc.useUtils();
  const [dialog, setDialog] = useState<DataDialog | null>(null);
  const [removing, setRemoving] = useState<AiDataSourceView | null>(null);
  const changed = () => void Promise.all([utils.ai.dataSources.list.invalidate(), utils.ai.scopes.list.invalidate(), utils.aiPlanning.runs.invalidate()]);
  const test = trpc.ai.dataSources.test.useMutation({
    onSuccess: (r, input) => {
      changed();
      if (!r.ok) return void toast.error(t(`settings.ai.data.error.${r.code}`));
      if (r.status === "ok") toast.success(t("settings.ai.data.checkedOk"));
      // Unsafe: what the role may do, and how to take it away, at once.
      else setDialog({ kind: "report", id: input.id });
    },
    onError: e => toastError(e),
  });
  const remove = trpc.ai.dataSources.delete.useMutation({
    onSuccess: r => {
      toast.success(r.stoppedRuns ? t("settings.ai.data.removedStopped", { count: r.stoppedRuns }) : t("settings.ai.data.removed"));
      changed();
    },
    onError: e => toastError(e),
  });
  const reported = dialog?.kind === "report" ? list.data?.find(s => s.id === dialog.id) : undefined;
  return (
    <SettingsGroup
      id="ai-data"
      title={t("settings.ai.data.title")}
      description={t("settings.ai.data.text")}
      keywords={t("settings.ai.data.keywords")}
      actions={
        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "new" })}>
          {t("settings.ai.data.add")}
        </Button>
      }
    >
      {list.error ? (
        <ErrorState message={errorText(list.error)} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <Skeleton className="h-24" />
      ) : list.data.length === 0 ? (
        <EmptyState title={t("settings.ai.data.none")} message={t("settings.ai.data.noneText")} />
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.data.title")}>
          {list.data.map(s => {
            const testing = test.isPending && test.variables?.id === s.id;
            return (
              <li key={s.id}>
                <ListRow
                  title={
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate">{s.name}</span>
                      <Chip variant="dot" tone={STATUS_TONE[s.status]}>
                        {t(`settings.ai.data.status.${s.status}`)}
                      </Chip>
                    </span>
                  }
                  meta={[
                    t("settings.ai.data.where", { login: s.login, host: s.host, port: s.port, database: s.database }),
                    s.rowsEnabled ? t("settings.ai.data.rowsUpTo", { count: s.rowCap }) : t("settings.ai.data.schemaOnly"),
                    t("settings.ai.data.scopes", { count: s.scopeIds.length }),
                    s.checkedAt !== null ? t("settings.ai.data.checked", { date: formatDate(s.checkedAt, "short") }) : null,
                    s.status === "failed" && isDataError(s.errorCode) ? t(`settings.ai.data.error.${s.errorCode}`) : null,
                    s.status === "unsafe" ? t("settings.ai.data.problems", { count: s.findings.filter(f => s.rowsEnabled || !isRowsFinding(f)).length }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  trail={
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="sm" variant="ghost" aria-busy={testing || undefined} aria-label={t("settings.ai.data.manageFor", { name: s.name })}>
                          {testing ? t("settings.ai.data.checking") : t("settings.ai.data.manage")}
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem disabled={test.isPending} onSelect={() => test.mutate({ id: s.id })}>
                          {t("settings.ai.data.check")}
                        </DropdownMenuItem>
                        {s.checkedAt !== null && s.status !== "failed" && <DropdownMenuItem onSelect={() => setDialog({ kind: "report", id: s.id })}>{t("settings.ai.data.report")}</DropdownMenuItem>}
                        <DropdownMenuItem onSelect={() => setDialog({ kind: "edit", source: s })}>{t("settings.ai.data.edit")}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setRemoving(s)}>{t("settings.ai.data.remove")}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      {dialog?.kind === "new" && <DataForm onClose={() => setDialog(null)} onSaved={() => (changed(), setDialog(null))} />}
      {dialog?.kind === "edit" && <DataForm source={dialog.source} onClose={() => setDialog(null)} onSaved={() => (changed(), setDialog(null))} />}
      {dialog?.kind === "report" && reported && <RoleReport source={reported} checking={test.isPending} onCheck={() => test.mutate({ id: reported.id })} onClose={() => setDialog(null)} />}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.data.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.data.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate({ id: removing.id })}>{t("settings.ai.data.removeConfirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

/** The lines of a list field, trimmed, blanks left out, with the numbers (as typed) of those that aren't valid names. */
function lines(text: string, valid: (s: string) => boolean): { values: string[]; bad: number[] } {
  const all = text.split("\n").map((l, i) => ({ text: l.trim(), line: i + 1 }));
  const kept = all.filter(l => l.text !== "");
  return { values: kept.map(l => l.text), bad: kept.filter(l => !valid(l.text)).map(l => l.line) };
}

/** The statements that make a role for this, shown to copy (the database and role as typed). */
const roleSql = (database: string, login: string) => {
  const role = login.trim() || "inkledger_ai";
  const db = database.trim() || "orders";
  return [
    `CREATE ROLE ${role} LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role};`,
    "-- Schema only: nothing more. Rows: only what analyses may read, for example",
    `GRANT USAGE ON SCHEMA public TO ${role};`,
    `GRANT SELECT ON public.orders, public.customers TO ${role};`,
    "-- Before PostgreSQL 15, also:",
    "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
  ].join("\n");
};

const SSL_OPTIONS: readonly AiSslMode[] = ["verify-full", "require", "disable"];

/** A new database, or one's settings; the password only when a new one is typed. */
function DataForm({ source, onClose, onSaved }: { source?: AiDataSourceView; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(source?.name ?? "");
  const [host, setHost] = useState(source?.host ?? "");
  const [port, setPort] = useState(String(source?.port ?? 5432));
  const [database, setDatabase] = useState(source?.database ?? "");
  const [login, setLogin] = useState(source?.login ?? "");
  const [password, setPassword] = useState("");
  const [sslMode, setSslMode] = useState<AiSslMode>(source?.sslMode ?? "verify-full");
  const [caCert, setCaCert] = useState(source?.caCert ?? "");
  const [allow, setAllow] = useState((source?.allowTables ?? []).join("\n"));
  const [deny, setDeny] = useState((source?.denyTables ?? []).join("\n"));
  const [masked, setMasked] = useState((source?.maskedColumns ?? []).join("\n"));
  const [rowsEnabled, setRowsEnabled] = useState(source?.rowsEnabled ?? false);
  const [rowCap, setRowCap] = useState(String(source?.rowCap ?? 100));
  const [timeoutS, setTimeoutS] = useState(String((source?.statementTimeoutMs ?? 5_000) / 1_000));
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const typed =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      guard.markDirty(true);
      setError(null);
      set(v);
    };
  const done = (r: { ok: true; stoppedRuns?: number } | { ok: false; problem: AiDataProblem }) => {
    if (!r.ok) return setError(t(`settings.ai.data.problem.${r.problem}`));
    guard.markDirty(false);
    if (!source) toast.success(t("settings.ai.data.added"));
    else toast.success(r.stoppedRuns ? t("settings.ai.data.savedStopped", { count: r.stoppedRuns }) : t("settings.ai.data.saved"));
    onSaved();
  };
  const create = trpc.ai.dataSources.create.useMutation({ onSuccess: done, onError: e => setError(errorText(e)) });
  const update = trpc.ai.dataSources.update.useMutation({ onSuccess: done, onError: e => setError(errorText(e)) });
  const pending = create.isPending || update.isPending;
  const allowLines = lines(allow, isTablePattern);
  const denyLines = lines(deny, isTablePattern);
  const maskedLines = lines(masked, isColumnPattern);
  const portN = Number(port);
  const capN = Number(rowCap);
  const timeoutMs = Math.round(Number(timeoutS) * 1_000);
  const numbersOk = Number.isInteger(portN) && portN >= 1 && portN <= 65_535 && Number.isInteger(capN) && capN >= 1 && capN <= ROW_CAP_MAX && timeoutMs >= 1_000 && timeoutMs <= STATEMENT_TIMEOUT_MAX_MS;
  const listsOk = !allowLines.bad.length && !denyLines.bad.length && !maskedLines.bad.length;
  const ready = name.trim() !== "" && host.trim() !== "" && database.trim() !== "" && login.trim() !== "" && (source !== undefined || password !== "") && numbersOk && listsOk;
  const save = () => {
    const fields = {
      name: name.trim(),
      host: host.trim(),
      port: portN,
      database: database.trim(),
      login: login.trim(),
      sslMode,
      caCert: sslMode === "verify-full" && caCert.trim() ? caCert.trim() : null,
      allowTables: allowLines.values,
      denyTables: denyLines.values,
      maskedColumns: maskedLines.values,
      rowsEnabled,
      rowCap: capN,
      statementTimeoutMs: timeoutMs,
    };
    if (source) update.mutate({ id: source.id, ...fields, password: password === "" ? null : password });
    else create.mutate({ ...fields, password });
  };
  const listField = (id: string, label: string, hint: string, value: string, set: (v: string) => void, bad: number[], placeholder: string) => (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} rows={3} spellCheck={false} placeholder={placeholder} value={value} aria-invalid={bad.length ? true : undefined} aria-describedby={`${id}-hint`} onChange={e => typed(set)(e.target.value)} />
      <p id={`${id}-hint`} className={bad.length ? "text-caption text-danger" : "text-caption text-muted-foreground"}>
        {bad.length ? t("settings.ai.data.badLines", { lines: bad.join(", ") }) : hint}
      </p>
    </div>
  );
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{source ? t("settings.ai.data.editTitle", { name: source.name }) : t("settings.ai.data.newTitle")}</DialogTitle>
            <DialogDescription>{source ? t("settings.ai.data.editText") : t("settings.ai.data.newText")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-data-name">{t("settings.ai.data.name")}</Label>
              <Input id="ai-data-name" autoComplete="off" maxLength={80} value={name} onChange={e => typed(setName)(e.target.value)} />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <Label htmlFor="ai-data-host">{t("settings.ai.data.host")}</Label>
                <Input id="ai-data-host" autoComplete="off" spellCheck={false} maxLength={253} placeholder="db.example.internal" value={host} aria-describedby="ai-data-host-hint" onChange={e => typed(setHost)(e.target.value)} />
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <Label htmlFor="ai-data-port">{t("settings.ai.data.port")}</Label>
                <Input id="ai-data-port" inputMode="numeric" autoComplete="off" value={port} onChange={e => typed(setPort)(e.target.value)} />
              </div>
            </div>
            <p id="ai-data-host-hint" className="-mt-1.5 text-caption text-muted-foreground">
              {t("settings.ai.data.hostHint")}
            </p>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-data-database">{t("settings.ai.data.database")}</Label>
              <Input id="ai-data-database" autoComplete="off" spellCheck={false} maxLength={63} value={database} onChange={e => typed(setDatabase)(e.target.value)} />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-data-login">{t("settings.ai.data.login")}</Label>
              <Input id="ai-data-login" autoComplete="off" spellCheck={false} maxLength={63} placeholder="inkledger_ai" value={login} aria-describedby="ai-data-login-hint" onChange={e => typed(setLogin)(e.target.value)} />
              <p id="ai-data-login-hint" className="text-caption text-muted-foreground">
                {t("settings.ai.data.loginHint")}
              </p>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="ai-data-password">{t("settings.ai.data.password")}</Label>
              <Input
                id="ai-data-password"
                type="password"
                autoComplete="new-password"
                maxLength={1_000}
                placeholder={source ? t("settings.ai.data.passwordKeep") : undefined}
                value={password}
                onChange={e => typed(setPassword)(e.target.value)}
              />
            </div>
            <Disclosure title={t("settings.ai.data.roleHow")}>
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <p className="text-caption text-muted-foreground">{t("settings.ai.data.roleHowText")}</p>
                <Textarea readOnly rows={7} aria-label={t("settings.ai.data.roleHow")} className="[overflow-wrap:anywhere]" value={roleSql(database, login)} onFocus={e => e.currentTarget.select()} />
                <div>
                  <CopyButton text={roleSql(database, login)} />
                </div>
              </div>
            </Disclosure>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <span className="text-body-sm font-medium">{t("settings.ai.data.tls")}</span>
              <SegmentedControl<AiSslMode> label={t("settings.ai.data.tls")} value={sslMode} onChange={typed(setSslMode)} options={SSL_OPTIONS.map(m => ({ value: m, label: t(`settings.ai.data.ssl.${m}`) }))} />
              <p className="text-caption text-muted-foreground">{t(`settings.ai.data.sslHint.${sslMode}`)}</p>
            </div>
            {sslMode === "verify-full" && (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <Label htmlFor="ai-data-ca">{t("settings.ai.data.ca")}</Label>
                <Textarea id="ai-data-ca" rows={3} spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" value={caCert} aria-describedby="ai-data-ca-hint" onChange={e => typed(setCaCert)(e.target.value)} />
                <p id="ai-data-ca-hint" className="text-caption text-muted-foreground">
                  {t("settings.ai.data.caHint")}
                </p>
              </div>
            )}
            {listField("ai-data-allow", t("settings.ai.data.allow"), t("settings.ai.data.allowHint"), allow, setAllow, allowLines.bad, "public.orders\nsales.*")}
            {listField("ai-data-deny", t("settings.ai.data.deny"), t("settings.ai.data.denyHint"), deny, setDeny, denyLines.bad, "public.users\naudit.*")}
            {listField("ai-data-masked", t("settings.ai.data.masked"), t("settings.ai.data.maskedHint"), masked, setMasked, maskedLines.bad, "email\ncustomers.phone")}
            <SettingsRow inline label={t("settings.ai.data.rows")} hint={t("settings.ai.data.rowsHint")}>
              <Switch aria-label={t("settings.ai.data.rows")} checked={rowsEnabled} onCheckedChange={typed(setRowsEnabled)} />
            </SettingsRow>
            <div className="grid grid-cols-2 gap-3">
              {rowsEnabled && (
                <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                  <Label htmlFor="ai-data-cap">{t("settings.ai.data.rowCap")}</Label>
                  <Input id="ai-data-cap" inputMode="numeric" autoComplete="off" value={rowCap} aria-describedby="ai-data-cap-hint" onChange={e => typed(setRowCap)(e.target.value)} />
                  <p id="ai-data-cap-hint" className="text-caption text-muted-foreground">
                    {t("settings.ai.data.rowCapHint", { max: ROW_CAP_MAX })}
                  </p>
                </div>
              )}
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <Label htmlFor="ai-data-timeout">{t("settings.ai.data.timeout")}</Label>
                <Input id="ai-data-timeout" inputMode="decimal" autoComplete="off" value={timeoutS} aria-describedby="ai-data-timeout-hint" onChange={e => typed(setTimeoutS)(e.target.value)} />
                <p id="ai-data-timeout-hint" className="text-caption text-muted-foreground">
                  {t("settings.ai.data.timeoutHint", { max: STATEMENT_TIMEOUT_MAX_MS / 1_000 })}
                </p>
              </div>
            </div>
            {source && <p className="text-caption text-muted-foreground">{t("settings.ai.data.editCheckHint")}</p>}
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={pending || !ready} onClick={save}>
              {source ? t("settings.ai.data.save") : t("settings.ai.data.addSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What the last check found: each thing the role may do beyond reading, on what, and how to take it away. */
function RoleReport({ source, checking, onCheck, onClose }: { source: AiDataSourceView; checking: boolean; onCheck: () => void; onClose: () => void }) {
  const blocking = source.findings.filter(f => source.rowsEnabled || !isRowsFinding(f));
  const later = source.findings.filter(f => !source.rowsEnabled && isRowsFinding(f));
  const item = (f: AiDataFinding) => (
    <li key={f.code}>
      <ListRow
        wrap
        title={t(`settings.ai.data.finding.${f.code}.title`)}
        meta={
          <>
            <span className="block">{f.names.join(", ") + (f.more ? ` ${t("settings.ai.data.andMore", { count: f.more })}` : "")}</span>
            <span className="block">{t(`settings.ai.data.finding.${f.code}.fix`)}</span>
          </>
        }
      />
    </li>
  );
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("settings.ai.data.reportTitle", { name: source.name })}</DialogTitle>
          <DialogDescription>
            {source.status === "unsafe" ? t("settings.ai.data.reportUnsafe", { login: source.login }) : source.status === "ok" ? t("settings.ai.data.reportOk", { login: source.login }) : t("settings.ai.data.reportNew")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3" aria-busy={checking || undefined}>
          {blocking.length > 0 && (
            <ul className="hairlines-y" aria-label={t("settings.ai.data.reportBlocking")}>
              {blocking.map(item)}
            </ul>
          )}
          {later.length > 0 && (
            <Disclosure title={t("settings.ai.data.reportRows")} count={later.length}>
              <p className="text-caption text-muted-foreground">{t("settings.ai.data.reportRowsText")}</p>
              <ul className="hairlines-y" aria-label={t("settings.ai.data.reportRows")}>
                {later.map(item)}
              </ul>
            </Disclosure>
          )}
          {source.serverVersion && <p className="text-caption text-muted-foreground">{t("settings.ai.data.serverVersion", { version: source.serverVersion })}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button disabled={checking} onClick={onCheck}>
            {checking ? t("settings.ai.data.checking") : t("settings.ai.data.checkAgain")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
