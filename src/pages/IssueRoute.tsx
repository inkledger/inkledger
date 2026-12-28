import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router";
import { surface } from "@/components/app/surface";
import { trpc } from "@/lib/trpc";
import { issuePath } from "@/lib/issues";
import { useConnections } from "@/hooks/useConnections";
import { useIssueByRef } from "@/hooks/useIssueByRef";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/app/PageHeader";
import { t } from "@/i18n";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/errorText";
import IssueDetail from "./IssueDetail";
import NotFound from "./NotFound";

function Loading() {
  return (
    <div className="grid gap-3 p-3 md:p-5">
      <Skeleton className="h-40 rounded-xl" />
      <Skeleton className="h-64 rounded-xl" />
    </div>
  );
}

/** /issues/:connectionId/:remoteId: the issue by its identity, whatever its key is now. */
export function IssueByRef() {
  const ref = useIssueByRef();
  if (ref.state === "loading") return <Loading />;
  if (ref.state === "error") return <ErrorState message={errorText(ref.error)} onRetry={ref.retry} />;
  if (ref.state === "foreign") return <Navigate to={issuePath({ key: ref.key })} replace />;
  if (ref.state === "missing") return <NotFound />;
  return <IssueDetail issueKey={ref.key} connectionId={ref.connectionId} />;
}

/** The same key on more than one connection: which one. */
function WhichIssue({ issueKey, candidates }: { issueKey: string; candidates: { connectionId: number; remoteId: string; key: string; summary: string }[] }) {
  const connections = useConnections().data ?? [];
  const where = (id: number) => {
    const c = connections.find(x => x.id === id);
    return c ? `${c.label || c.name} · ${c.host}` : "";
  };
  return (
    <>
      <PageHeader title={issueKey} description={t("pages.issueDetail.whichOne")} />
      <ul className="grid gap-2 p-3 md:p-5">
        {candidates.map(c => (
          <li key={c.connectionId}>
            <Link
              to={issuePath({ key: c.key, connectionId: c.connectionId, remoteId: c.remoteId })}
              {...surface("card")}
              className="block rounded-lg border bg-card p-3 transition-colors hover:bg-accent/60 focus-visible:outline-clear focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="block truncate text-body-sm font-medium">{c.summary}</span>
              <span className="block truncate text-caption text-muted-foreground">{where(c.connectionId)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

/** A link a colleague sent, to an issue on a tracker the reader has no connection to: which one, and where to link it. */
function NoConnection({ issueKey, host }: { issueKey: string; host: string }) {
  return (
    <EmptyState
      title={t("pages.issueDetail.notLinked", { key: issueKey, host })}
      message={t("pages.issueDetail.notLinkedHint", { host })}
      action={
        <Button asChild variant="outline">
          <Link to="/settings/connections">{t("pages.issueDetail.linkTracker")}</Link>
        </Button>
      }
    />
  );
}

/**
 * A link sent by a colleague (issueSharePath: /issues/:key?on=<site>&id=<its id there>): to the same
 * issue on the reader's own connection to that site. Two connections to it: found by the key, as any other.
 */
function SharedIssue({ issueKey, host, remoteId }: { issueKey: string; host: string; remoteId: string | null }) {
  const connections = useConnections();
  const { hash } = useLocation();
  if (connections.isError && !connections.data) return <ErrorState message={errorText(connections.error)} onRetry={() => void connections.refetch()} />;
  if (!connections.data) return <Loading />;
  const there = connections.data.filter(c => c.role === "tracker" && c.webHost === host);
  if (there.length === 0) return <NoConnection issueKey={issueKey} host={host} />;
  if (there.length === 1) return <Navigate to={`${issuePath({ key: issueKey, connectionId: there[0].id, remoteId })}${hash}`} replace />;
  return <LocatedIssue issueKey={issueKey} />;
}

/**
 * /issues/:key, from older links and typed keys: to the issue's own link
 * when the catalogue has it (an old key too), a choice when two connections
 * have that key, else shown live by its key. ?c= names the connection when
 * the link knows it (a timer, a notification): never a choice then.
 */
export function IssueByKey() {
  const { key = "" } = useParams();
  const [params] = useSearchParams();
  const on = params.get("on");
  if (on) return <SharedIssue issueKey={key} host={on} remoteId={params.get("id")} />;
  return <LocatedIssue issueKey={key} connectionId={Number(params.get("c")) || undefined} />;
}

function LocatedIssue({ issueKey: key, connectionId }: { issueKey: string; connectionId?: number }) {
  // An anchor (#comment-…, a TODO's link) goes along to the issue's own link.
  const { hash } = useLocation();
  const found = trpc.issues.locate.useQuery({ key, ...(connectionId ? { connectionId } : {}) });
  if (found.isPending) return <Loading />;
  if (found.data && "ambiguous" in found.data) return <WhichIssue issueKey={key} candidates={found.data.candidates} />;
  if (found.data) return <Navigate to={`${issuePath({ key: found.data.key, connectionId: found.data.connectionId, remoteId: found.data.remoteId })}${hash}`} replace />;
  return <IssueDetail issueKey={key} connectionId={connectionId} />;
}
