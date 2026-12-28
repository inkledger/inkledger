import { useMemo, useState } from "react";
import { Navigate } from "react-router";
import { BoardCard } from "@/components/board/BoardCard";
import { BoardColumn } from "@/components/board/BoardColumn";
import { ExternalLink } from "@/components/app/ExternalLink";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelSection } from "@/components/app/Panel";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useProviderName } from "@/hooks/useConnections";
import { useIssueByRef } from "@/hooks/useIssueByRef";
import { errorText } from "@/lib/errorText";
import { issueBoard } from "@/lib/issueBoard";
import { issuePath } from "@/lib/issues";
import { deviceSetting } from "@/lib/storage";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import NotFound from "./NotFound";

/** Cards drawn at first in a column, and added by each "Show more". */
const COLUMN_PAGE = 50;
/** At most this many folded columns kept (the oldest dropped first). */
const MAX_FOLDED = 200;

/** The folded columns, kept on this device and shared by every issue's board (a status folded on one is folded on all). */
const folded = deviceSetting<readonly string[]>(
  "ikl-issue-board-folded",
  raw => {
    try {
      const ids: unknown = JSON.parse(raw ?? "[]");
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string").slice(-MAX_FOLDED) : [];
    } catch {
      return [];
    }
  },
  ids => (ids.length > 0 ? JSON.stringify(ids) : null)
);
const toggleFolded = (id: string) => {
  const now = folded.get();
  folded.set(now.includes(id) ? now.filter(x => x !== id) : [...now, id].slice(-MAX_FOLDED));
};

/** /issues/:connectionId/:remoteId/board: the issues tied to an issue, as a board to look at. */
export default function IssueBoard() {
  const ref = useIssueByRef();
  if (ref.state === "loading") return <Loading />;
  if (ref.state === "error") return <ErrorState message={errorText(ref.error)} onRetry={ref.retry} />;
  if (ref.state === "foreign") return <Navigate to={issuePath({ key: ref.key })} replace />;
  if (ref.state === "missing") return <NotFound />;
  return <BoardOf key={`${ref.connectionId}:${ref.key}`} issueKey={ref.key} connectionId={ref.connectionId} />;
}

function Loading() {
  return (
    <div className="flex gap-3 overflow-hidden p-5 md:p-6" role="status" aria-label={t("common.loading")}>
      {[0, 1, 2].map(i => (
        <div key={i} className="grid min-w-[16rem] flex-1 content-start gap-2" aria-hidden>
          <Skeleton className="h-9" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ))}
    </div>
  );
}

/**
 * The issue's children, sub-tasks and linked issues, read live with who has each and when it last changed:
 * a column per status of the tracker, cards to look at and open (nothing moves from here). An issue may
 * not be in the catalogue: cards name it by its key on the connection, which opens it either way.
 */
function BoardOf({ issueKey, connectionId }: { issueKey: string; connectionId: number }) {
  const issue = trpc.issues.get.useQuery({ key: issueKey, connectionId }, { retry: false });
  const read = trpc.issues.relations.useQuery({ key: issueKey, connectionId, details: true }, { retry: false, staleTime: 30_000 });
  const provider = useProviderName(connectionId);
  const closed = folded.use();
  const [shownIn, setShownIn] = useState<Record<string, number>>({});
  const r = read.data;
  const columns = useMemo(() => (r ? issueBoard(r) : []), [r]);
  const count = columns.reduce((n, c) => n + c.cards.length, 0);

  let body: React.ReactNode;
  if (!r && read.isPending) body = <Loading />;
  else if (!r) body = <ErrorState message={errorText(read.error)} onRetry={() => void read.refetch()} />;
  else if (count === 0) body = <EmptyState art="inbox" title={t("views.issueBoard.emptyTitle")} message={t("views.issueBoard.emptyMessage", { key: issueKey })} />;
  else
    body = (
      <PanelSection className="flex min-h-0 flex-1 flex-col">
        {!r.detailsComplete && (
          <div role="status" className="mb-3 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">{t("views.issueBoard.partial", { provider })}</span>
            <Button variant="outline" size="sm" disabled={read.isFetching} onClick={() => void read.refetch()}>
              {t("common.retry")}
            </Button>
          </div>
        )}
        {!r.childrenComplete && (
          <p role="status" className="mb-3 text-body-sm text-muted-foreground">
            {t("views.issueBoard.cut", { count: r.children.length })}{" "}
            {issue.data?.url && <ExternalLink url={issue.data.url}>{t("views.issue.related.openAll", { provider })}</ExternalLink>}
          </p>
        )}
        <div
          data-overflow-ok
          data-scroll-key="issue-board-columns"
          aria-busy={read.isFetching || undefined}
          className="cast-room-x cast-room-y flex min-h-0 flex-1 snap-x snap-mandatory gap-[calc(2*var(--surface-room))] overflow-x-auto [--room-x:0.25rem] [scrollbar-gutter:stable]"
        >
          {columns.map(column => {
            const shown = column.cards.slice(0, shownIn[column.id] ?? COLUMN_PAGE);
            const more = column.cards.length - shown.length;
            return (
              <BoardColumn
                key={column.id}
                title={column.status}
                category={column.category}
                count={column.cards.length}
                collapsed={closed.includes(column.id)}
                onToggleCollapsed={() => toggleFolded(column.id)}
                scrollKey={`issue-board-${column.id}`}
                empty={false}
              >
                {shown.map(({ row, ties }) => (
                  <BoardCard
                    key={row.remoteId}
                    readOnly
                    viewOnly
                    issue={{ connectionId, key: row.key, summary: row.title, status: row.status, category: row.category, priority: null, favorite: 0, dueDate: null, relevantAt: row.updatedAt }}
                    assignee={row.assigneeKnown ? { name: row.assignee ?? "", nobody: row.assignee === null } : "unknown"}
                    ties={ties}
                  />
                ))}
                {more > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => setShownIn(s => ({ ...s, [column.id]: shown.length + COLUMN_PAGE }))}>
                    {t("pages.board.showMore", { count: Math.min(more, COLUMN_PAGE) })}
                  </Button>
                )}
              </BoardColumn>
            );
          })}
        </div>
      </PanelSection>
    );

  return (
    <div data-fill-page className="flex flex-col lg:min-h-0 lg:flex-1">
      <PageHeader
        sticky
        back
        title={issue.data?.summary ?? issueKey}
        documentTitle={`${issueKey} · ${t("views.issueBoard.name")}`}
        breadcrumbCurrent={issueKey}
        description={count > 0 ? t("views.issueBoard.description", { key: issueKey, count }) : issueKey}
      />
      {body}
    </div>
  );
}
