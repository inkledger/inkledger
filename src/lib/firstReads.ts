import type { QueryClient } from "@tanstack/react-query";

/**
 * An invalidation wins over a first read still on its way. React Query restarts a running fetch on a
 * refetch only when the query already has data; on its first read it hands back the read in flight, whose
 * answer may come from before the change that invalidated it (a mail pinned while a slow tracker holds
 * the issue page's batch), and then stands as fresh. So a refetch that cancels running fetches (the
 * default, as every invalidation does) first drops such a read silently: the refetch starts anew, and
 * whoever awaited the old read gets the new answer. Only the queries the refetch will run are touched.
 * Once per client.
 */
const restarted = new WeakSet<QueryClient>();

export function restartFirstReads(client: QueryClient) {
  if (restarted.has(client)) return;
  restarted.add(client);
  const refetch = client.refetchQueries.bind(client);
  client.refetchQueries = (...[filters, options]: Parameters<typeof refetch>) => {
    if (options?.cancelRefetch !== false) {
      for (const query of client.getQueryCache().findAll(filters)) {
        if (query.state.data === undefined && query.state.fetchStatus !== "idle" && !query.isDisabled() && !query.isStatic()) {
          void query.cancel({ silent: true });
        }
      }
    }
    return refetch(filters, options);
  };
}
