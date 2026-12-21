import { toastError, failureText } from "@/lib/errorText";
import { useState } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useBuckets } from "@/hooks/useBuckets";
import { useConnections } from "@/hooks/useConnections";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { StatusColumnsEditor, type StatusColumn } from "@/components/settings/StatusColumnsEditor";
import { FormError } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { t } from "@/i18n";
import { surface } from "@/components/app/surface";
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

type Source = { connectionId: number; containerId: number | null };
type BoardMode = "lanes" | "category" | "custom";
type Column = StatusColumn;
type Draft = { id?: number; name: string; sources: Source[]; query: string; boardMode: BoardMode; columns: Column[] };
const EMPTY: Draft = { name: "", sources: [], query: "", boardMode: "lanes", columns: [] };

/**
 * The bucket's own board columns: a name each, and which statuses of each of
 * its trackers fall in it, on the shared columns editor.
 */
function ColumnsEditor({ connectionIds, columns, onChange }: { connectionIds: number[]; columns: Column[]; onChange: (c: Column[]) => void }) {
  const connections = useConnections().data ?? [];
  const statuses = trpc.buckets.statuses.useQuery(undefined, { staleTime: 60_000 }).data ?? [];
  const trackers = connectionIds.map(id => {
    const c = connections.find(x => x.id === id);
    return { id, name: c ? c.label || c.name : String(id) };
  });
  return <StatusColumnsEditor trackers={trackers} statuses={statuses} columns={columns} onChange={onChange} />;
}

const same = (a: Source, b: Source) => a.connectionId === b.connectionId && a.containerId === b.containerId;

/** Name and sources of a bucket: whole trackers, or some of their projects. */
function BucketForm({ draft, onDone }: { draft: Draft; onDone: () => void }) {
  const utils = trpc.useUtils();
  const connections = useConnections().data ?? [];
  const containers = trpc.buckets.sources.useQuery().data ?? [];
  const [name, setName] = useState(draft.name);
  const [sources, setSources] = useState<Source[]>(draft.sources);
  const [query, setQuery] = useState(draft.query);
  const [boardMode, setBoardMode] = useState<BoardMode>(draft.boardMode);
  const [columns, setColumns] = useState<Column[]>(draft.columns);
  const [error, setError] = useState<string | null>(null);
  const save = trpc.buckets.save.useMutation({
    onSuccess: () => {
      void utils.invalidate();
      toast.success(t("settings.buckets.saved", { name }));
      onDone();
    },
    onError: e => setError(failureText(e)),
  });
  const toggle = (s: Source, on: boolean) => setSources(prev => (on ? [...prev.filter(p => !same(p, s)), s] : prev.filter(p => !same(p, s))));
  const has = (s: Source) => sources.some(p => same(p, s));
  return (
    <form
      className="grid gap-4"
      onSubmit={e => {
        e.preventDefault();
        setError(null);
        save.mutate({ id: draft.id, name, sources, query, boardMode: boardMode === "custom" && columns.length === 0 ? "lanes" : boardMode, columns: columns.filter(c => c.name.trim()) });
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="bucket-name">{t("settings.buckets.name")}</Label>
        <Input id="bucket-name" value={name} onChange={e => setName(e.target.value)} placeholder={t("settings.buckets.namePlaceholder")} required />
      </div>
      <fieldset className="grid max-h-80 gap-3 overflow-y-auto">
        <legend className="mb-1 text-body-sm font-medium">{t("settings.buckets.sources")}</legend>
        {connections.map(c => {
          const whole = { connectionId: c.id, containerId: null };
          const own = containers.filter(x => x.connectionId === c.id);
          return (
            <div key={c.id} className="grid gap-1.5">
              <label className="flex items-center gap-2 text-body-sm font-medium">
                <Checkbox checked={has(whole)} onCheckedChange={on => toggle(whole, on === true)} />
                {c.label || c.host} <span className="font-normal text-muted-foreground">· {t("settings.buckets.wholeTracker", { name: c.name })}</span>
              </label>
              {!has(whole) &&
                own.map(x => {
                  const one = { connectionId: c.id, containerId: x.id };
                  return (
                    <label key={x.id} className="ml-6 flex items-center gap-2 text-body-sm">
                      <Checkbox checked={has(one)} onCheckedChange={on => toggle(one, on === true)} />
                      {x.key}
                      {x.name && x.name !== x.key && <span className="text-muted-foreground">{x.name}</span>}
                    </label>
                  );
                })}
            </div>
          );
        })}
      </fieldset>
      <div className="grid gap-2">
        <Label htmlFor="bucket-query">{t("settings.buckets.query")}</Label>
        <Input id="bucket-query" value={query} onChange={e => setQuery(e.target.value)} placeholder={t("settings.buckets.queryPlaceholder")} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="bucket-board">{t("settings.buckets.boardMode")}</Label>
        <select id="bucket-board" {...surface("control")} className="h-9 rounded-md border bg-background px-2 text-body-sm" value={boardMode} onChange={e => setBoardMode(e.target.value as BoardMode)}>
          <option value="lanes">{t("pages.board.modeLanes")}</option>
          <option value="category">{t("pages.board.modeCategory")}</option>
          <option value="custom">{t("pages.board.modeCustom")}</option>
        </select>
      </div>
      {boardMode === "custom" && (
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-body-sm font-medium">{t("settings.buckets.columns")}</legend>
          <ColumnsEditor connectionIds={[...new Set(sources.map(s => s.connectionId))]} columns={columns} onChange={setColumns} />
        </fieldset>
      )}
      <FormError message={error} />
      <Button type="submit" disabled={save.isPending || sources.length === 0 || name.trim() === ""}>
        {t("common.save")}
      </Button>
    </form>
  );
}

export function BucketsSection() {
  const utils = trpc.useUtils();
  const { buckets, active } = useBuckets();
  const [editing, setEditing] = useState<Draft | null>(null);
  // Its sources, query and board columns go with it, for good: asked first.
  const [deleting, setDeleting] = useState<{ id: number; name: string } | null>(null);
  const remove = trpc.buckets.delete.useMutation({ onSuccess: () => void utils.invalidate(), onError: e => toastError(e) });
  const order = trpc.buckets.reorder.useMutation({ onSuccess: () => void utils.buckets.list.invalidate() });
  const reorder = (i: number, d: -1 | 1) => {
    const ids = buckets.map(b => b.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    order.mutate({ ids });
  };
  return (
    <SettingsGroup
      id="buckets-list"
      title={t("settings.buckets.title")}
      description={t("settings.buckets.description")}
      keywords={t("settings.buckets.keywords")}
      actions={
        <Button size="sm" onClick={() => setEditing(EMPTY)}>
          <Plus />
          {t("settings.buckets.new")}
        </Button>
      }
    >
      {buckets.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">{t("settings.buckets.none")}</p>
      ) : (
        <ul className="hairlines-y">
          {buckets.map((b, i) => (
            <li key={b.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-body-sm font-medium">
                  {b.name}
                  {active?.id === b.id && <span className="ml-2 text-caption font-normal text-muted-foreground">{t("settings.buckets.onHere")}</span>}
                </p>
                <p className="truncate text-caption text-muted-foreground">{[t("settings.buckets.sourceCount", { count: b.sources.length }), b.query].filter(Boolean).join(" · ")}</p>
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={t("settings.buckets.actions", { name: b.name })}>
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setEditing({ id: b.id, name: b.name, sources: b.sources, query: b.query, boardMode: b.boardMode, columns: b.columns.map(c => ({ name: c.name, statuses: c.statuses })) })}>
                    {t("settings.buckets.edit")}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={i === 0} onSelect={() => reorder(i, -1)}>
                    {t("settings.buckets.moveUp")}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={i === buckets.length - 1} onSelect={() => reorder(i, 1)}>
                    {t("settings.buckets.moveDown")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setDeleting({ id: b.id, name: b.name })}>{t("settings.buckets.delete")}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={editing !== null} onOpenChange={o => !o && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing?.id ? t("settings.buckets.edit") : t("settings.buckets.new")}</DialogTitle>
            <DialogDescription>{t("settings.buckets.formHint")}</DialogDescription>
          </DialogHeader>
          {editing && <BucketForm draft={editing} onDone={() => setEditing(null)} />}
        </DialogContent>
      </Dialog>
      <AlertDialog open={deleting !== null} onOpenChange={o => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.buckets.deleteTitle", { name: deleting?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.buckets.deleteHint")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction destructive disabled={remove.isPending} onClick={() => deleting && remove.mutate({ id: deleting.id })}>
              {t("settings.buckets.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}
