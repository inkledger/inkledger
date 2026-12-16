import { useState } from "react";
import { toast } from "sonner";
import { X } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { ListRow } from "@/components/app/ListRow";
import { Chip } from "@/components/app/Chip";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { t } from "@/i18n";

/**
 * Settings › Agent access › My work vs. Claude's (docs/work/agent-activity.md): the opt-in (off by
 * default), the apps that count as testing, and the teammates who see the split in Reports.
 */
export function AgentSplitGroup() {
  const utils = trpc.useUtils();
  const settings = trpc.agentActivity.settings.useQuery();
  const refresh = () => void utils.agentActivity.settings.invalidate();
  const setOn = trpc.agentActivity.setOn.useMutation({ onSuccess: refresh, onError: (e) => toastError(e) });
  const setTesting = trpc.agentActivity.setTesting.useMutation({ onSuccess: refresh, onError: (e) => toastError(e) });
  const removeApp = trpc.agentActivity.removeApp.useMutation({ onSuccess: refresh, onError: (e) => toastError(e) });
  const busy = setOn.isPending || setTesting.isPending || removeApp.isPending;

  return (
    <SettingsGroup id="agents-split" title={t("settings.agents.split.title")} description={t("settings.agents.split.text")} keywords={t("settings.agents.split.keywords")}>
      {settings.isError ? (
        <ErrorState message={errorText(settings.error)} onRetry={() => void settings.refetch()} className="py-4" />
      ) : !settings.data ? (
        <Skeleton className="h-16" />
      ) : (
        <div className="grid max-w-prose gap-5" aria-busy={busy || undefined}>
          <SettingsRow label={t("settings.agents.split.on")} htmlFor="agent-split-on" inline hint={t("settings.agents.split.onHint")}>
            <Switch id="agent-split-on" checked={settings.data.on} disabled={setOn.isPending} onCheckedChange={(on) => setOn.mutate({ on })} />
          </SettingsRow>
          {settings.data.on && (
            <>
              <div className="grid gap-2">
                <h4 className="text-body-sm font-medium">{t("settings.agents.split.appsTitle")}</h4>
                <p className="text-caption text-muted-foreground">{t("settings.agents.split.appsText")}</p>
                {settings.data.apps.length === 0 ? (
                  <p className="text-body-sm text-muted-foreground">{t("settings.agents.split.noApps")}</p>
                ) : (
                  <ul className="grid divide-y">
                    {settings.data.apps.map((a) => (
                      <ListRow
                        key={a.appId}
                        title={a.name || a.appId}
                        meta={a.name && a.name !== a.appId ? a.appId : undefined}
                        trail={
                          <>
                            <label className="inline-flex items-center gap-2 text-body-sm">
                              <Switch checked={a.testing} disabled={busy} onCheckedChange={(testing) => setTesting.mutate({ appId: a.appId, testing })} aria-label={`${t("settings.agents.split.testing")}: ${a.name || a.appId}`} />
                              <span>{t("settings.agents.split.testing")}</span>
                            </label>
                            <Button variant="ghost" size="icon-sm" disabled={busy} onClick={() => removeApp.mutate({ appId: a.appId })} aria-label={t("settings.agents.split.removeApp", { name: a.name || a.appId })}>
                              <X />
                            </Button>
                          </>
                        }
                      />
                    ))}
                  </ul>
                )}
              </div>
              <Viewers />
            </>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}

/** The teammates who see my split in Reports: add from the people I share a team with, revoke any time. */
function Viewers() {
  const utils = trpc.useUtils();
  const viewers = trpc.agentActivity.viewers.useQuery();
  const [pick, setPick] = useState("");
  const refresh = () => void utils.agentActivity.viewers.invalidate();
  const grant = trpc.agentActivity.grant.useMutation({
    onSuccess: (_r, v) => {
      toast.success(t("settings.agents.split.granted", { name: viewers.data?.candidates.find((p) => p.id === v.viewerId)?.name ?? "" }));
      setPick("");
      refresh();
    },
    onError: (e) => toastError(e),
  });
  const revoke = trpc.agentActivity.revoke.useMutation({
    onSuccess: (_r, v) => {
      toast.success(t("settings.agents.split.revoked", { name: viewers.data?.granted.find((p) => p.id === v.viewerId)?.name ?? "" }));
      refresh();
    },
    onError: (e) => toastError(e),
  });
  const busy = grant.isPending || revoke.isPending;
  return (
    <div className="grid gap-2" aria-busy={busy || undefined}>
      <h4 className="text-body-sm font-medium">{t("settings.agents.split.viewersTitle")}</h4>
      <p className="text-caption text-muted-foreground">{t("settings.agents.split.viewersText")}</p>
      {viewers.isError ? (
        <ErrorState message={errorText(viewers.error)} onRetry={() => void viewers.refetch()} className="py-4" />
      ) : !viewers.data ? (
        <Skeleton className="h-10" />
      ) : (
        <>
          {viewers.data.granted.length === 0 ? (
            <p className="text-body-sm text-muted-foreground">{t("settings.agents.split.noViewers")}</p>
          ) : (
            <ul className="grid divide-y">
              {viewers.data.granted.map((p) => (
                <ListRow
                  key={p.id}
                  title={p.name}
                  trail={
                    <>
                      {!p.sharesTeam && <Chip tone="warning" variant="dot">{t("settings.agents.split.leftTeam")}</Chip>}
                      <Button variant="ghost" size="icon-sm" disabled={busy} onClick={() => revoke.mutate({ viewerId: p.id })} aria-label={t("settings.agents.split.revokeViewer", { name: p.name })}>
                        <X />
                      </Button>
                    </>
                  }
                />
              ))}
            </ul>
          )}
          {viewers.data.candidates.length === 0 ? (
            viewers.data.granted.length === 0 && <p className="text-caption text-muted-foreground">{t("settings.agents.split.noTeammates")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Select value={pick} onValueChange={setPick}>
                <SelectTrigger className="w-56" aria-label={t("settings.agents.split.pickViewer")}>
                  <SelectValue placeholder={t("settings.agents.split.pickViewer")} />
                </SelectTrigger>
                <SelectContent>
                  {viewers.data.candidates.map((p) => (
                    <SelectItem key={p.id} value={String(p.id)}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button variant="outline" disabled={!pick || busy} onClick={() => grant.mutate({ viewerId: Number(pick) })}>
                {t("settings.agents.split.addViewer")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
