import { trpc } from "@/lib/trpc";

type Utils = ReturnType<typeof trpc.useUtils>;

/** Refresh the lists that show issues (Issues, the Board and the palette's catalogue, the favorites). */
const invalidateLists = (utils: Utils) => [utils.issues.list.invalidate(), utils.issues.all.invalidate(), utils.issues.favorites.invalidate()];

export function useInvalidateIssues() {
  const utils = trpc.useUtils();
  return () => Promise.all(invalidateLists(utils));
}

/**
 * After the local follow flag of an issue changed: the issue and the lists carry it, nothing else does
 * (comments, description, history... are tracker calls that would refetch for no reason).
 */
export const invalidateAfterFollow = (utils: Utils, key: string) => Promise.all([utils.issues.get.invalidate({ key }), ...invalidateLists(utils)]);
