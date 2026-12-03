import { RefreshCw } from "lucide-react";
import { ToggleChip } from "@/components/app/ToggleChip";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { useConnections } from "@/hooks/useConnections";
import type { PeoplePicks } from "@/hooks/usePeoplePicks";
import { errorText } from "@/lib/errorText";
import { personKey } from "@/lib/urlCodecs";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/**
 * Who is shown (the People filter, on the Board and the Issues list): each person a pressed filter chip
 * that takes them off, how many issues, "Read again", "Show only mine"; then what failed on a connection
 * and whose list was cut, each said on its own.
 */
export function PeopleBar({ people, label, count, className }: { people: PeoplePicks; label: string; count: number; className?: string }) {
  const connections = useConnections().data ?? [];
  const trackers = connections.filter(c => c.role === "tracker");
  const connectionName = (id: number) => {
    const c = connections.find(x => x.id === id);
    return c ? c.label || c.name : String(id);
  };
  const { picks, remote, others, refreshing } = people;
  return (
    <div className={cn("flex shrink-0 flex-col gap-1.5", className)}>
      <div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
        {picks.map(p => {
          const name = people.nameOf(p);
          return (
            <ToggleChip key={personKey(p)} size="sm" pressed onClick={() => people.toggle(p)} title={t("pages.board.people.remove", { name })}>
              <span className="max-w-60 truncate">{trackers.length > 1 ? `${name} · ${connectionName(p.connectionId)}` : name}</span>
            </ToggleChip>
          );
        })}
        <span className="text-caption tabular text-muted-foreground">{t("pages.board.people.total", { count })}</span>
        {others.length > 0 && (
          <Button variant="ghost" size="sm" onClick={() => void people.refresh()} disabled={refreshing} aria-busy={refreshing}>
            <RefreshCw className="h-4 w-4" aria-hidden />
            {t("pages.board.people.refresh")}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={people.clear}>
          {t("pages.board.people.clear")}
        </Button>
        <span role="status" className="sr-only">
          {refreshing ? t("pages.board.people.refreshing") : remote.isFetching ? t("pages.board.people.loading") : ""}
        </span>
      </div>
      {(remote.data?.groups ?? []).flatMap(g => [
        ...(g.failed
          ? [
              <p key={`f${g.connectionId}`} role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
                {t("pages.board.people.failed", { connection: connectionName(g.connectionId), message: g.failed })} ·{" "}
                <button type="button" className="underline underline-offset-4 hover:text-foreground" onClick={() => void people.refresh()}>
                  {t("pages.board.people.retry")}
                </button>
              </p>,
            ]
          : []),
        ...g.people
          .filter(p => !p.complete)
          .map(p => {
            const name = people.nameOf({ connectionId: g.connectionId, remoteId: p.remoteId });
            return (
              <p key={`c${g.connectionId}|${p.remoteId ?? "~"}`} className="text-caption text-muted-foreground">
                {p.total === null ? t("pages.board.people.cutUnknown", { name, shown: p.count }) : t("pages.board.people.cut", { name, shown: p.count, total: p.total })}
              </p>
            );
          }),
      ])}
      {remote.error && <ErrorState message={errorText(remote.error)} onRetry={() => void remote.refetch()} />}
    </div>
  );
}
