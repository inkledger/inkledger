import { trpc } from "@/lib/trpc";
import type { RepositoryView } from "@contracts/code";

/** A repository of the server read again now, for a window whose save was refused; undefined: it is gone. */
export function useRepoNow(): (id: number) => Promise<RepositoryView | undefined> {
  const utils = trpc.useUtils();
  return async id => (await utils.ai.repos.list.fetch(undefined, { staleTime: 0 })).find(r => r.id === id);
}
