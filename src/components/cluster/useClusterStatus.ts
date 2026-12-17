import { trpc } from "@/lib/trpc";

/** How often the page reads the cluster again (the processes beat every 15 s). */
export const CLUSTER_REFRESH_MS = 15_000;

/** The snapshot, read again on the product's own beat while the page is open. */
export function useClusterStatus(enabled: boolean) {
  return trpc.cluster.status.useQuery(undefined, { enabled, refetchInterval: CLUSTER_REFRESH_MS, refetchIntervalInBackground: false });
}
