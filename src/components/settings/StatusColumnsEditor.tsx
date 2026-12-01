import { useState } from "react";
import { ArrowDown, ArrowUp, MoreHorizontal, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { surface } from "@/components/app/surface";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/** A status chip dragged between the editor's columns (only those; dropped text is ignored). */
const STATUS_DRAG = "application/x-bucket-status";
const MAX_COLUMNS = 12;

/** A column and the statuses that fall in it, per tracker (its connection id as the key). */
export type StatusColumn = { name: string; statuses: Record<string, string[]> };

/**
 * Columns of statuses: which statuses of each tracker fall in which column (a status in one column at
 * most), set on a board of the columns by dragging the statuses or from each one's menu. The columns
 * are named, ordered, added and removed here too, unless `fixed` (a set the caller gives, as they are).
 */
export function StatusColumnsEditor({
  trackers,
  statuses,
  columns,
  onChange,
  fixed = false,
  noColumnLabel,
}: {
  /** The trackers whose statuses are placed, in order, with the name each is shown by. */
  trackers: readonly { id: number; name: string }[];
  /** Every status each tracker has: a chip each. */
  statuses: readonly { connectionId: number; status: string }[];
  columns: StatusColumn[];
  onChange: (c: StatusColumn[]) => void;
  /** The columns as given: no renaming, reordering, adding or removing. */
  fixed?: boolean;
  /** What the place of the statuses in no column is called ("No column"; "To classify" for areas) */
  noColumnLabel?: string;
}) {
  const [dragOver, setDragOver] = useState<string | null>(null);
  const set = (i: number, c: StatusColumn) => onChange(columns.map((x, j) => (j === i ? c : x)));
  const where = (conn: number, status: string) => columns.findIndex(c => (c.statuses[String(conn)] ?? []).includes(status));
  const assign = (conn: number, status: string, to: number) =>
    onChange(
      columns.map((c, j) => {
        const list = (c.statuses[String(conn)] ?? []).filter(s => s !== status);
        return { ...c, statuses: { ...c.statuses, [String(conn)]: j === to ? [...list, status] : list } };
      })
    );
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= columns.length) return;
    const next = [...columns];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  return (
    <div className="grid gap-3">
      {!fixed && columns.map((c, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input aria-label={t("settings.buckets.columnName", { n: i + 1 })} value={c.name} onChange={e => set(i, { ...c, name: e.target.value })} className="h-8" />
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t("settings.buckets.columnUp", { name: c.name })} disabled={i === 0} onClick={() => move(i, -1)}>
            <ArrowUp />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t("settings.buckets.columnDown", { name: c.name })} disabled={i === columns.length - 1} onClick={() => move(i, 1)}>
            <ArrowDown />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t("settings.buckets.columnRemove", { name: c.name })} onClick={() => onChange(columns.filter((_, j) => j !== i))}>
            <X />
          </Button>
        </div>
      ))}
      {!fixed && columns.length < MAX_COLUMNS && (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...columns, { name: t("settings.buckets.columnDefault", { n: columns.length + 1 }), statuses: {} }])}>
          <Plus />
          {t("settings.buckets.columnAdd")}
        </Button>
      )}
      {/* The board itself is the editor: each status a chip, dragged into its column; its menu moves it by
          keyboard (or screen reader). A status sits in one column at most, as the Board draws it. */}
      {columns.length > 0 &&
        trackers.map(({ id: conn, name }) => {
          const own = statuses.filter(s => s.connectionId === conn);
          if (own.length === 0) return null;
          const targets = [{ index: -1, name: noColumnLabel ?? t("settings.buckets.noColumn") }, ...columns.map((col, index) => ({ index, name: col.name }))];
          return (
            <section key={conn} aria-label={t("settings.buckets.mapOf", { name })} className="region grid gap-1.5">
              <p className="text-caption font-medium text-muted-foreground">{name}</p>
              <div {...surface("ground")} className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 rounded-lg border bg-muted/30 p-2">
                {targets.map(target => {
                  const inIt = own.filter(s => where(conn, s.status) === target.index);
                  const over = dragOver === `${conn}:${target.index}`;
                  return (
                    <div
                      key={target.index}
                      role="group"
                      aria-label={`${target.name} (${inIt.length})`}
                      data-bucket-column={target.index}
                      {...surface(target.index === -1 ? "glass" : "card")}
                      className={cn("min-h-20 rounded-md border p-1.5 transition-colors", target.index === -1 ? "border-dashed bg-transparent" : "bg-card", over && "ring-2 ring-ring")}
                      onDragOver={e => {
                        if (!e.dataTransfer.types.includes(STATUS_DRAG)) return;
                        e.preventDefault();
                        setDragOver(`${conn}:${target.index}`);
                      }}
                      onDragLeave={() => setDragOver(v => (v === `${conn}:${target.index}` ? null : v))}
                      onDrop={e => {
                        setDragOver(null);
                        const raw = e.dataTransfer.getData(STATUS_DRAG);
                        if (!raw) return;
                        e.preventDefault();
                        const dropped: unknown = JSON.parse(raw);
                        if (typeof dropped === "object" && dropped !== null && "conn" in dropped && "status" in dropped && dropped.conn === conn && typeof dropped.status === "string") assign(conn, dropped.status, target.index);
                      }}
                    >
                      <p className="truncate px-1 text-caption font-semibold">
                        {target.name} <span className="font-normal text-muted-foreground tabular">{inIt.length}</span>
                      </p>
                      <ul className="mt-1 flex flex-wrap gap-1">
                        {inIt.map(st => (
                          <li
                            key={st.status}
                            draggable
                            onDragStart={e => {
                              e.dataTransfer.setData(STATUS_DRAG, JSON.stringify({ conn, status: st.status }));
                              e.dataTransfer.effectAllowed = "move";
                            }}
                            {...surface("chip")}
                            className="flex max-w-full cursor-grab items-center rounded-md border bg-background pl-2 text-caption active:cursor-grabbing"
                          >
                            <span className="truncate">{st.status}</span>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button type="button" variant="ghost" size="icon-sm" className="size-6 shrink-0" aria-label={t("settings.buckets.statusColumn", { status: st.status })}>
                                  <MoreHorizontal className="h-3.5 w-3.5" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="start">
                                {targets.filter(x => x.index !== target.index).map(x => (
                                  <DropdownMenuItem key={x.index} onSelect={() => assign(conn, st.status, x.index)}>
                                    {t("settings.buckets.moveTo", { name: x.name })}
                                  </DropdownMenuItem>
                                ))}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
    </div>
  );
}
