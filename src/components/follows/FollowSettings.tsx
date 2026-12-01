import { useState } from "react";
import { toast } from "sonner";
import { Settings2 } from "lucide-react";
import { FOLLOW_LIMITS } from "@contracts/follow";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/app/States";
import { useConnections } from "@/hooks/useConnections";
import { errorText, toastError } from "@/lib/errorText";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { AreasDialog, type FollowedProject } from "./AreasDialog";

/**
 * Settings → Notifications → Followed projects: per tracker, the projects followed (picked from those it lists),
 * and per followed project whether its new issues are announced, and its statuses' areas.
 */
export function FollowSettings() {
  const trackers = (useConnections().data ?? []).filter((c) => c.role === "tracker");
  const list = trpc.follows.list.useQuery();
  const [editing, setEditing] = useState<FollowedProject | null>(null);
  const utils = trpc.useUtils();
  const notify = trpc.follows.setNotify.useMutation({ onSuccess: () => void utils.follows.list.invalidate(), onError: (e) => toastError(e) });
  return (
    <SettingsGroup id="notify-follow" title={t("pages.notifications.followed.settingsTitle")} description={t("pages.notifications.followed.settingsDescription")} keywords={t("pages.notifications.followed.settingsKeywords")}>
      {trackers.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">{t("pages.notifications.followed.settingsNone")}</p>
      ) : (
        <div className="grid gap-5">
          {trackers.map((c) => (
            <TrackerProjects key={c.id} connectionId={c.id} name={c.label || c.name} />
          ))}
          {(list.data ?? []).length > 0 && (
            <ul className="hairlines-y">
              {(list.data ?? []).map((p) => (
                <li key={p.id} className="flex min-h-target flex-wrap items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-body-sm font-medium">
                      {p.key} <span className="font-normal text-muted-foreground">{p.name !== p.key ? p.name : ""}</span>
                    </p>
                    <p className="truncate text-caption text-muted-foreground">{p.provider}</p>
                  </div>
                  <label className="flex items-center gap-2 text-body-sm">
                    <Switch checked={p.notify} aria-label={t("pages.notifications.followed.notifyLabel", { project: p.key })} onCheckedChange={(on) => notify.mutate({ followId: p.id, notify: on })} />
                    {t("pages.notifications.followed.notify")}
                  </label>
                  <Button variant="outline" size="sm" onClick={() => setEditing(p)} aria-label={t("pages.notifications.followed.editAreas", { project: p.key })}>
                    <Settings2 className="h-4 w-4" aria-hidden />
                    {t("pages.notifications.followed.editAreasShort")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {editing && <AreasDialog project={editing} open onOpenChange={(open) => !open && setEditing(null)} />}
    </SettingsGroup>
  );
}

/** One tracker's projects to pick from (as the tracker lists them), saved together. */
function TrackerProjects({ connectionId, name }: { connectionId: number; name: string }) {
  const utils = trpc.useUtils();
  const options = trpc.follows.options.useQuery({ connectionId });
  // The user's picks over what is followed now (none made: as followed).
  const [edited, setPicked] = useState<Set<string> | null>(null);
  const picked = edited ?? (options.data ? new Set(options.data.containers.filter((c) => c.followed).map((c) => c.remoteId)) : null);
  const save = trpc.follows.set.useMutation({
    onSuccess: async () => {
      toast.success(t("pages.notifications.followed.saved", { name }));
      setPicked(null);
      await Promise.all([utils.follows.list.invalidate(), utils.follows.options.invalidate({ connectionId })]);
    },
    onError: (e) => toastError(e),
  });
  if (options.isPending) return <Skeleton className="h-16" aria-hidden />;
  if (options.error) return <ErrorState message={errorText(options.error)} onRetry={() => void options.refetch()} />;
  const max = FOLLOW_LIMITS.projectsPerConnection;
  const changed = picked !== null && (picked.size !== options.data.containers.filter((c) => c.followed).length || options.data.containers.some((c) => c.followed !== picked.has(c.remoteId)));
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-body-sm font-medium">{t("pages.notifications.followed.pick", { name })}</legend>
      {!options.data.available ? (
        <p className="text-caption text-muted-foreground">{t("pages.notifications.followed.notAvailable", { provider: options.data.provider })}</p>
      ) : options.data.containers.length === 0 ? (
        <p className="text-caption text-muted-foreground">{t("pages.notifications.followed.noProjects", { name })}</p>
      ) : (
        <>
          <div className="grid max-h-60 grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-4 gap-y-1 overflow-y-auto">
            {options.data.containers.map((c) => (
              <label key={c.remoteId} className="flex min-h-target min-w-0 items-center gap-2 text-body-sm">
                <Checkbox
                  checked={picked?.has(c.remoteId) ?? false}
                  disabled={!picked?.has(c.remoteId) && (picked?.size ?? 0) >= max}
                  onCheckedChange={(on) => {
                    const next = new Set(picked);
                    if (on === true) next.add(c.remoteId);
                    else next.delete(c.remoteId);
                    setPicked(next);
                  }}
                />
                <span className="truncate">{c.key}</span>
                {c.name && c.name !== c.key && <span className="truncate text-muted-foreground">{c.name}</span>}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={!changed || save.isPending} onClick={() => picked && save.mutate({ connectionId, remoteIds: [...picked] })}>
              {t("common.save")}
            </Button>
            <span className="text-caption text-muted-foreground">{t("pages.notifications.followed.limit", { max })}</span>
          </div>
        </>
      )}
    </fieldset>
  );
}
