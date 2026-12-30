// Settings › AI, for administrators: the organisation's Claude keys and the database passwords
// stored before 0.3.7. Nothing uses them any more, so there is one thing to do with each: delete
// it. Draws nothing once none is left.
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { ListRow } from "@/components/app/ListRow";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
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

type Stored = { kind: "key" | "database"; id: number; name: string; what: string };

export function StoredSecrets() {
  const keys = trpc.ai.orgKeys.list.useQuery();
  const databases = trpc.ai.dataSources.list.useQuery();
  const utils = trpc.useUtils();
  const [removing, setRemoving] = useState<Stored | null>(null);
  const done = {
    onSuccess: () => {
      toast.success(t("settings.ai.stored.removed"));
      void Promise.all([utils.ai.orgKeys.list.invalidate(), utils.ai.dataSources.list.invalidate()]);
    },
    onError: (e: unknown) => toastError(e),
  };
  const removeKey = trpc.ai.orgKeys.delete.useMutation(done);
  const removeDatabase = trpc.ai.dataSources.delete.useMutation(done);
  const failed = keys.error ?? databases.error;
  const rows: Stored[] = [
    ...(keys.data ?? []).map((k): Stored => ({ kind: "key", id: k.id, name: k.name, what: t("settings.ai.stored.key", { last4: k.last4 }) })),
    ...(databases.data ?? []).map((d): Stored => ({ kind: "database", id: d.id, name: d.name, what: t("settings.ai.stored.database") })),
  ];
  if (!failed && rows.length === 0) return null;
  return (
    <SettingsGroup id="ai-stored" title={t("settings.ai.stored.title")} description={t("settings.ai.stored.text")} keywords={t("settings.ai.stored.keywords")}>
      {failed ? (
        <ErrorState message={errorText(failed)} onRetry={() => void Promise.all([keys.refetch(), databases.refetch()])} />
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.stored.title")}>
          {rows.map(r => (
            <li key={`${r.kind}-${r.id}`}>
              <ListRow
                title={<span className="truncate">{r.name}</span>}
                meta={r.what}
                trail={
                  <Button size="sm" variant="ghost" aria-label={t("settings.ai.stored.removeFor", { name: r.name })} onClick={() => setRemoving(r)}>
                    {t("settings.ai.stored.remove")}
                  </Button>
                }
              />
            </li>
          ))}
        </ul>
      )}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.stored.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.stored.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => removing && (removing.kind === "key" ? removeKey : removeDatabase).mutate({ id: removing.id })}
            >
              {t("settings.ai.stored.remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}
