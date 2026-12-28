import { useParams, useSearchParams } from "react-router";
import { trpc } from "@/lib/trpc";
import { useConnections } from "@/hooks/useConnections";

/** The issue a link by identity names: looked up, found, not there, or not readable now. */
export type IssueByRefState =
  | { state: "loading" }
  | { state: "found"; key: string; connectionId: number }
  | { state: "error"; error: unknown; retry: () => void }
  /** The connection is someone else's (an address copied from their browser): only the key says which issue it is. */
  | { state: "foreign"; key: string }
  | { state: "missing" };

/** The issue of /issues/:connectionId/:remoteId (and its board): by its identity, whatever its key is now. */
export function useIssueByRef(): IssueByRefState {
  const { connectionId = "", remoteId = "" } = useParams();
  const conn = Number(connectionId);
  // Not in the catalogue (a tracker search hit): the key the link carries, live from its tracker.
  const [params] = useSearchParams();
  const key = params.get("k");
  const enabled = conn > 0 && remoteId !== "";
  const found = trpc.issues.locate.useQuery({ connectionId: conn, remoteId }, { enabled });
  const connections = useConnections();
  // A link that names no connection is never looked up: a disabled query stays pending for good.
  if (enabled && found.isPending) return { state: "loading" };
  if (!found.data && key && conn > 0) {
    if (connections.isPending) return { state: "loading" };
    if (connections.data && !connections.data.some(c => c.id === conn)) return { state: "foreign", key };
    return { state: "found", key, connectionId: conn };
  }
  // A failed lookup is not a missing issue; a failed refetch keeps the issue found before.
  if (found.isError && !found.data) return { state: "error", error: found.error, retry: () => void found.refetch() };
  if (!found.data || "ambiguous" in found.data) return { state: "missing" };
  return { state: "found", key: found.data.key, connectionId: found.data.connectionId };
}
