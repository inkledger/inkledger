import { toastError } from "@/lib/errorText";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { branchName, commitMessage, copyLater, copyText } from "@/lib/issues";
import { dayAndTime } from "@/lib/dates";
import { toast } from "sonner";
import { issueSharePath } from "@contracts/links";
import { t } from "@/i18n";
import { useInvalidateIssues } from "@/hooks/useInvalidateIssues";
import { providerNameIn, useConnections } from "@/hooks/useConnections";

/**
 * Favorite / watch / hide / restore an issue, refreshing every list that shows it.
 * Calls go through the vanilla client: the row that started them may be gone
 * (hidden) by the time "Cancel" is clicked, and must still work.
 */
export function useIssueActions() {
  const utils = trpc.useUtils();
  const invalidateIssues = useInvalidateIssues();
  const connections = useConnections().data;
  const [pending, setPending] = useState(false);
  const refresh = () => Promise.all([invalidateIssues(), utils.issues.get.invalidate(), utils.stats.invalidate()]);
  const run = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    setPending(true);
    try {
      return await work();
    } catch (e) {
      toastError(e);
      return undefined;
    } finally {
      setPending(false);
      await refresh();
    }
  };
  const api = utils.client.issues;

  /** Back to visible; a former favorite returns to its old place. */
  const restore = (key: string, connectionId?: number, favorite?: { rank: number }) =>
    run(async () => {
      await api.setHidden.mutate({ key, connectionId, hidden: false });
      if (!favorite) return;
      await api.toggleFavorite.mutate({ key, connectionId });
      const favorites = (await api.all.query())
        .filter(i => i.favorite === 1 && !(i.key === key && (connectionId === undefined || i.connectionId === connectionId)))
        .map(i => ({ key: i.key, connectionId: i.connectionId, rank: i.favoriteRank }));
      const at = favorites.findIndex(f => f.rank > favorite.rank);
      const items: { key: string; connectionId?: number }[] = favorites.map(f => ({
        key: f.key,
        connectionId: f.connectionId,
      }));
      items.splice(at === -1 ? items.length : at, 0, { key, connectionId });
      await api.reorderFavorites.mutate({ items });
    });

  const copy = async (text: string, what: string) => {
    if (await copyText(text))
      toast.success(t("ui.issueActions.copied", { what }), { description: text });
    else toast.error(t("ui.issueActions.copyFailed"));
  };

  /** The issue as Markdown for an agent, its attachments as links valid for `minutes` (docs/work/ideas/issue-copy.md). */
  const copyForAgent = async (key: string, connectionId: number | undefined, minutes: number) => {
    const made = api.copyForAgent.mutate({ key, connectionId, minutes });
    const copied = await copyLater(made.then(r => r.markdown));
    try {
      const { expiresAt } = await made;
      if (copied) toast.success(t("pages.issueDetail.copiedUntil", { time: dayAndTime(expiresAt) }));
      else toast.error(t("ui.issueActions.copyFailed"));
    } catch (e) {
      toastError(e);
    }
  };

  /** "Analyse": a terminal command starting the coding agent on the issue (contracts/analyze.ts). */
  const copyAnalyze = async (key: string, connectionId: number | undefined) => {
    const made = api.analyzeCommand.mutate({ key, connectionId });
    const copied = await copyLater(made.then(r => r.command));
    try {
      const { repositories } = await made;
      if (copied) toast.success(t("pages.issueDetail.analyzeCopied"), { description: t(repositories ? "pages.issueDetail.analyzeHint" : "pages.issueDetail.analyzeHintLocal") });
      else toast.error(t("ui.issueActions.copyFailed"));
    } catch (e) {
      toastError(e);
    }
  };

  return {
    copyForAgent,
    copyAnalyze,
    copyKey: (key: string) => copy(key, t("ui.issueActions.key")),
    /** A link that opens the issue here for whoever gets it, on their own connection to its tracker. */
    copyLink: (i: { key: string; remoteId?: string | null; connectionId?: number | null }) => {
      const host = connections?.find(c => c.id === i.connectionId)?.webHost;
      return copy(new URL(issueSharePath(i, host), window.location.origin).href, t("ui.issueActions.link"));
    },
    copyBranch: (i: { key: string; summary: string; issueType?: string }) =>
      copy(branchName(i.key, i.summary, { issueType: i.issueType }), t("ui.issueActions.branch")),
    /** "KEY Summary": Jira links a commit to the issue by the key in its message. */
    copyCommit: (i: { key: string; summary: string }) =>
      copy(commitMessage(i.key, i.summary), t("ui.issueActions.commit")),
    toggleFavorite: (key: string, connectionId?: number) =>
      run(() => api.toggleFavorite.mutate({ key, connectionId })),
    hide: (key: string, connectionId?: number) =>
      run(async () => {
        const r = await api.setHidden.mutate({ key, connectionId, hidden: true });
        toast.success(t("ui.issueActions.hidden", { key }), {
          description: t("ui.issueActions.hiddenHint"),
          action: {
            label: t("common.cancel"),
            onClick: () =>
              void restore(
                key,
                connectionId,
                r.wasFavorite ? { rank: r.previousRank } : undefined
              ),
          },
        });
      }),
    /** Watch / stop watching on its tracker (Jira's "Watch"): the issue joins "Watching on {provider}". */
    setWatching: (key: string, watch: boolean, connectionId?: number) =>
      run(async () => {
        await api.watch.mutate({ key, connectionId, watch });
        const provider = providerNameIn(connections ?? [], connectionId);
        toast.success(t(watch ? "ui.issueActions.watching" : "ui.issueActions.unwatching", { key, provider }), {
          description: watch
            ? t("ui.issueActions.watchingHint", { provider })
            : undefined,
        });
      }),
    restore: (key: string, connectionId?: number) =>
      run(async () => {
        await api.setHidden.mutate({ key, connectionId, hidden: false });
        toast.success(t("ui.issueActions.visible", { key }));
      }),
    pending,
  };
}
