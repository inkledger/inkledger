import { useState } from "react";
import { toast } from "sonner";
import { FOLLOW_AREAS } from "@contracts/follow";
import { StatusColumnsEditor, type StatusColumn } from "@/components/settings/StatusColumnsEditor";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/app/States";
import { errorText, toastError } from "@/lib/errorText";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";

export type FollowedProject = { id: number; connectionId: number; key: string; name: string; provider: string };

/**
 * A followed project's statuses in its three areas, on the Buckets' columns editor with three fixed columns: a
 * status left in no column is active, to classify. Until the first save the areas are proposed by category.
 * Mount it while open (its edits start afresh each time).
 */
export function AreasDialog({ project, open, onOpenChange }: { project: FollowedProject; open: boolean; onOpenChange: (open: boolean) => void }) {
  const utils = trpc.useUtils();
  const statuses = trpc.follows.statuses.useQuery({ followId: project.id }, { enabled: open });
  // The user's edits over what the server says (mounted while open: they start afresh each time).
  const [edited, setColumns] = useState<StatusColumn[] | null>(null);
  const conn = String(project.connectionId);
  const columns =
    edited ?? (statuses.data ? FOLLOW_AREAS.map((area) => ({ name: t(`pages.notifications.followed.areas.${area}`), statuses: { [conn]: statuses.data.filter((s) => s.area === area && !s.unclassified).map((s) => s.name) } })) : null);
  const save = trpc.follows.setAreas.useMutation({
    onSuccess: async () => {
      toast.success(t("pages.notifications.followed.areasSaved", { project: project.key }));
      await Promise.all([utils.follows.board.invalidate({ followId: project.id }), utils.follows.statuses.invalidate({ followId: project.id }), utils.follows.list.invalidate()]);
      onOpenChange(false);
    },
    onError: (e) => toastError(e),
  });
  const unseen = (statuses.data ?? []).filter((s) => !s.seen).map((s) => s.name);
  const submit = () => {
    if (!columns || !statuses.data) return;
    const areas = FOLLOW_AREAS.flatMap((area, i) =>
      (columns[i]?.statuses[conn] ?? []).flatMap((name) => {
        const s = statuses.data.find((x) => x.name === name);
        return s ? [{ statusKey: s.key, statusName: s.name, area }] : [];
      }),
    );
    save.mutate({ followId: project.id, areas });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("pages.notifications.followed.areasTitle", { project: project.name || project.key })}</DialogTitle>
          <DialogDescription>{t("pages.notifications.followed.areasHint")}</DialogDescription>
        </DialogHeader>
        {statuses.error ? (
          <ErrorState message={errorText(statuses.error)} onRetry={() => void statuses.refetch()} />
        ) : !columns || !statuses.data ? (
          <div className="grid gap-2" role="status" aria-label={t("common.loading")}>
            <Skeleton className="h-20" aria-hidden />
          </div>
        ) : (
          <div className="grid gap-3">
            <StatusColumnsEditor
              fixed
              trackers={[{ id: project.connectionId, name: project.provider }]}
              statuses={statuses.data.map((s) => ({ connectionId: project.connectionId, status: s.name }))}
              columns={columns}
              onChange={setColumns}
              noColumnLabel={t("pages.notifications.followed.toClassify")}
            />
            {unseen.length > 0 && <p className="text-caption text-muted-foreground">{t("pages.notifications.followed.notSeen", { statuses: unseen.join(", ") })}</p>}
            <div className="flex justify-end">
              <Button onClick={submit} disabled={save.isPending}>
                {t("pages.notifications.followed.saveAreas")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
