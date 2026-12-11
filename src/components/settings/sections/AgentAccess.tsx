import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bot, Unlink } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ListRow } from "@/components/app/ListRow";
import { Chip } from "@/components/app/Chip";
import { EmptyState, ErrorState } from "@/components/app/States";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { errorText, toastError } from "@/lib/errorText";
import { mediumDate } from "@/lib/dates";
import { agentLinkConfirm, agentLinkStatus, agentLinkStore, agentUnlink, isNative } from "@/lib/native";
import { t } from "@/i18n";

/**
 * Settings → Agent access (docs/work/agent-mcp.md): a coding agent on the user's Mac reads their
 * issues through the inkledger app (MCP), with a read-only key the app keeps in the Keychain.
 * Linking happens only in the app; every key is listed here and can be revoked from anywhere.
 */
export function AgentAccessSection() {
  return (
    <>
      <LinkGroup />
      <KeysGroup />
    </>
  );
}

const LINK_QUERY = ["native", "agentLink"] as const;

/** This server and the app on this computer: linked or not, and the switch. */
function LinkGroup() {
  const native = isNative();
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: LINK_QUERY, queryFn: async () => (await agentLinkStatus()) ?? { supported: false, linked: false }, enabled: native });
  const create = trpc.agentKeys.create.useMutation();
  const revoke = trpc.agentKeys.revoke.useMutation();
  const done = () => {
    void queryClient.invalidateQueries({ queryKey: LINK_QUERY });
    void utils.agentKeys.list.invalidate();
  };
  const link = useMutation({
    mutationFn: async () => {
      const label = await agentLinkConfirm();
      if (!label) return false;
      const made = await create.mutateAsync({ label });
      try {
        await agentLinkStore(made.key);
      } catch (e) {
        // Not kept: the key must not outlive the attempt.
        await revoke.mutateAsync({ id: made.id }).catch(() => undefined);
        throw e;
      }
      return true;
    },
    onSuccess: (linked) => {
      if (linked) toast.success(t("settings.agents.linked"));
      done();
    },
    onError: (e) => toastError(e),
  });
  const unlink = useMutation({
    mutationFn: agentUnlink,
    onSuccess: () => {
      toast.success(t("settings.agents.unlinked"));
      done();
    },
    onError: (e) => toastError(e),
  });

  return (
    <SettingsGroup id="agents-link" title={t("settings.agents.linkTitle")} description={t("settings.agents.linkText")} keywords={t("settings.agents.linkKeywords")}>
      {!native ? (
        <p className="max-w-prose text-body-sm text-muted-foreground">{t("settings.agents.onlyInApp")}</p>
      ) : status.isError ? (
        <ErrorState message={errorText(status.error)} onRetry={() => void status.refetch()} className="py-4" />
      ) : !status.data ? (
        <Skeleton className="h-9 w-48" />
      ) : !status.data.supported ? (
        <p className="max-w-prose text-body-sm text-muted-foreground">{t("settings.agents.onlyMac")}</p>
      ) : (
        <div className="grid max-w-prose gap-3">
          <p className="text-body-sm" role="status">
            {status.data.linked ? t("settings.agents.isLinked") : t("settings.agents.notLinked")}
          </p>
          <div className="flex flex-wrap gap-2">
            {status.data.linked ? (
              <Button variant="outline" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
                <Unlink />
                {t("settings.agents.unlink")}
              </Button>
            ) : (
              <Button onClick={() => link.mutate()} disabled={link.isPending}>
                <Bot />
                {t("settings.agents.link")}
              </Button>
            )}
          </div>
          <p className="text-caption text-muted-foreground">{t("settings.agents.plugin")}</p>
        </div>
      )}
    </SettingsGroup>
  );
}

/** Every key of the account: where it was made, when it was last used, revoked or not. */
function KeysGroup() {
  const utils = trpc.useUtils();
  const keys = trpc.agentKeys.list.useQuery();
  const [asking, setAsking] = useState<{ id: number; label: string } | null>(null);
  const revoke = trpc.agentKeys.revoke.useMutation({
    onSuccess: () => {
      toast.success(t("settings.agents.revoked"));
      void utils.agentKeys.list.invalidate();
    },
    onError: (e) => toastError(e),
  });

  return (
    <SettingsGroup id="agents-keys" title={t("settings.agents.keysTitle")} description={t("settings.agents.keysText")} keywords={t("settings.agents.keysKeywords")}>
      {keys.isError ? (
        <ErrorState message={errorText(keys.error)} onRetry={() => void keys.refetch()} className="py-4" />
      ) : keys.isPending ? (
        <Skeleton className="h-16" />
      ) : keys.data.length === 0 ? (
        <EmptyState icon={Bot} title={t("settings.agents.noKeys")} message={t("settings.agents.noKeysHint")} className="py-4" />
      ) : (
        <div className="grid max-w-prose divide-y" aria-busy={revoke.isPending}>
          {keys.data.map((k) => (
            <ListRow
              key={k.id}
              title={k.label}
              meta={
                k.revokedAt
                  ? t("settings.agents.revokedOn", { date: mediumDate(k.revokedAt) })
                  : k.lastUsedAt
                    ? t("settings.agents.usedOn", { date: mediumDate(k.lastUsedAt) })
                    : t("settings.agents.madeOn", { date: mediumDate(k.createdAt) })
              }
              trail={
                k.revokedAt ? (
                  <Chip tone="neutral">{t("settings.agents.revokedChip")}</Chip>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => setAsking({ id: k.id, label: k.label })} disabled={revoke.isPending}>
                    {t("settings.agents.revoke")}
                  </Button>
                )
              }
            />
          ))}
        </div>
      )}
      <AlertDialog open={asking !== null} onOpenChange={(o) => !o && setAsking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.agents.revokeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.agents.revokeConfirm", { label: asking?.label ?? "" })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction destructive onClick={() => asking && revoke.mutate({ id: asking.id })}>
              {t("settings.agents.revoke")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}
