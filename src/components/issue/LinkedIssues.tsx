import { Link } from "react-router";
import { KanbanSquare } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { issuePath } from "@/lib/issues";
import { hasIssueBoard } from "@/lib/issueBoard";
import { issueBoardPath } from "@contracts/links";
import { useProviderName } from "@/hooks/useConnections";
import { isClosed, isWaiting } from "@contracts/categories";
import { PanelSection } from "@/components/app/Panel";
import { SectionLabel } from "@/components/app/PageHeader";
import { ListRow } from "@/components/app/ListRow";
import { Collection } from "@/components/app/Collection";
import { Disclosure } from "@/components/app/Disclosure";
import { ExternalLink } from "@/components/app/ExternalLink";
import { Chip } from "@/components/app/Chip";
import { statusCategoryTone } from "@/lib/jira";
import { Button } from "@/components/ui/button";
import { PersonAvatar } from "@/components/chat/People";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../api/router";
import { t } from "@/i18n";

type Relations = inferRouterOutputs<AppRouter>["issues"]["relations"];
type Row = Relations["children"][number];

/** Up to this many rows a list shows whole; a longer one shows ROW_BUDGET rows, then "Show all N". */
const WHOLE_UP_TO = 5;
const ROW_BUDGET = 4;
/** A group longer than this is split by status category, its done ones folded. */
const SPLIT_OVER = 5;

/**
 * What the issue is tied to on its tracker, read live (issues.relations): its parent, the issues it groups
 * (an epic's children), its sub-tasks and its links by type and end ("blocks", "is blocked by"), each a
 * row that opens the issue here (live when not imported). Hidden when there is none, while it loads and
 * when the tracker can't say. A long group is split by status category, done ones folded (§7.1: bounded,
 * nothing hidden for good). More than a parent: the way to them as a board.
 */
export function LinkedIssues({ issueKey, connectionId, remoteId, trackerUrl }: { issueKey: string; connectionId?: number | null; remoteId?: string | null; trackerUrl?: string | null }) {
  const read = trpc.issues.relations.useQuery({ key: issueKey, connectionId: connectionId ?? undefined }, { retry: false, staleTime: 60_000 });
  const provider = useProviderName(read.data?.connectionId);
  const r = read.data;
  if (!r) return null;
  const count = (r.parent ? 1 : 0) + r.children.length + r.subtasks.length + r.links.reduce((n, g) => n + g.issues.length, 0);
  if (count === 0) return null;
  const on = r.connectionId;
  return (
    <PanelSection
      title={
        <>
          {t("views.issue.related.title")}
          <span className="ms-2 tabular-nums text-body-sm font-normal text-muted-foreground">{r.childrenComplete ? count : `${count}+`}</span>
        </>
      }
      actions={
        remoteId &&
        hasIssueBoard(r) && (
          <Button asChild variant="outline" size="sm">
            <Link to={issueBoardPath({ key: issueKey, connectionId: on, remoteId })}>
              <KanbanSquare className="h-4 w-4" aria-hidden />
              {t("views.issue.related.openBoard")}
            </Link>
          </Button>
        )
      }
      className="border-b"
    >
      <div className="grid gap-5">
        {r.parent && <Group label={t("views.issue.related.parent")} rows={[r.parent]} on={on} />}
        {r.children.length > 0 && (
          <Group label={t("views.issue.related.children")} rows={r.children} on={on} more={!r.childrenComplete}>
            {!r.childrenComplete && (
              <p className="text-caption text-muted-foreground">
                {t("views.issue.related.more", { count: r.children.length })}{" "}
                {trackerUrl && <ExternalLink url={trackerUrl}>{t("views.issue.related.openAll", { provider })}</ExternalLink>}
              </p>
            )}
          </Group>
        )}
        {r.subtasks.length > 0 && <Group label={t("views.issue.related.subtasks")} rows={r.subtasks} on={on} />}
        {r.links.map(g => (
          <Group key={`${g.typeId}:${g.label}`} label={g.label} rows={g.issues} on={on} />
        ))}
      </div>
    </PanelSection>
  );
}

/** One group: its label and count, its rows (split by status category when long), what follows it. */
function Group({ label, rows, on, more = false, children }: { label: string; rows: Row[]; on: number; more?: boolean; children?: React.ReactNode }) {
  const split = rows.length > SPLIT_OVER;
  const todo = rows.filter(r => isWaiting(r.category));
  const doing = rows.filter(r => !isWaiting(r.category) && !isClosed(r.category));
  const done = rows.filter(r => isClosed(r.category));
  return (
    // Rows a little tighter than a page list's: the gap between them is the Collection's own, in every list here.
    // A region: its rows' status gives way by the group's own width (a phone), never the window's.
    <section className="region grid min-w-0 gap-1.5 [--row-pad:0.25rem]" aria-label={label}>
      <SectionLabel as="h3" className="px-0">
        {label} <span className="tabular-nums">{more ? `${rows.length}+` : rows.length}</span>
      </SectionLabel>
      {split ? (
        <>
          {todo.length > 0 && <Rows label={t("views.issue.related.todo")} rows={todo} on={on} named />}
          {doing.length > 0 && <Rows label={t("views.issue.related.doing")} rows={doing} on={on} named />}
          {done.length > 0 && (
            // Done ones folded: the work left reads first. The Disclosure's own inset is the section's.
            <Disclosure title={t("views.issue.related.done")} count={done.length} level={4} className="-mx-5 border-b-0 md:-mx-6">
              <Rows label={t("views.issue.related.done")} rows={done} on={on} />
            </Disclosure>
          )}
        </>
      ) : (
        <Rows label={label} rows={[...todo, ...doing, ...done]} on={on} />
      )}
      {children}
    </section>
  );
}

/** A list of rows: whole when short, else a budget then "Show all N" (Collection). `named` draws its label above it. */
function Rows({ label, rows, on, named = false }: { label: string; rows: Row[]; on: number; named?: boolean }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      {named && (
        <h4 className="text-caption text-muted-foreground">
          {label} <span className="tabular-nums">{rows.length}</span>
        </h4>
      )}
      {rows.length <= WHOLE_UP_TO ? (
        <ul aria-label={label} className="grid min-w-0 gap-2">
          {rows.map(row => (
            <li key={row.remoteId} className="min-w-0">
              <RelatedRow row={row} on={on} />
            </li>
          ))}
        </ul>
      ) : (
        <Collection items={rows} keyOf={row => row.remoteId} render={row => <RelatedRow row={row} on={on} />} rows={ROW_BUDGET} maxColumns={1} label={label} />
      )}
    </div>
  );
}

/** A related issue: its title, key and type, its status, who has it; the whole row opens it. */
function RelatedRow({ row, on }: { row: Row; on: number }) {
  return (
    <Link
      to={issuePath({ key: row.key, connectionId: on, remoteId: row.remoteId })}
      className="-mx-2 block rounded-md px-2 outline-clear hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ListRow
        title={row.title}
        meta={[row.key, row.type].filter(Boolean).join(" · ")}
        trail={
          <>
            {/* A long status ("In attesa di approvazione del cliente") is cut in a narrow group, whole on hover,
                so the title keeps its room; wider, it shows whole. */}
            <Chip variant="dot" tone={statusCategoryTone(row.category)} title={row.status} className="max-w-36 @m:max-w-none">
              <span className="min-w-0 truncate">{row.status}</span>
            </Chip>
            {row.assignee && (
              <span title={row.assignee} className="flex">
                <span className="sr-only">{t("views.issue.related.assignee", { name: row.assignee })}</span>
                <PersonAvatar name={row.assignee} size="xs" />
              </span>
            )}
          </>
        }
      />
    </Link>
  );
}
