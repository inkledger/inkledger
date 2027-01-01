import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { errorText, failureText } from "@/lib/errorText";
import { ErrorState } from "@/components/app/States";
import { namesList } from "@/components/chat/chatText";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { t } from "@/i18n";

/** Every name: whoever restores answers for each. */
const all = (names: string[]) => ({ names: namesList(names, names.length) });

/**
 * Asked before a backup is restored: what becomes of its accounts (who stays off, whose password is the old
 * one, who is an owner again), and who gets back in when this server can't know who was turned off since.
 * An off-site copy is downloaded first, so the same is said of it before anything changes: after a restore
 * whoever did it may be signed out, and would never read it. A refusal stays in the dialog, with the choices.
 */
export function RestoreBackupDialog({ name, offsite = false, onClose }: { name: string; offsite?: boolean; onClose: () => void }) {
  const utils = trpc.useUtils();
  const [here, setHere] = useState(!offsite);
  const preview = trpc.backup.restorePreview.useQuery({ name }, { enabled: here, retry: false, staleTime: 0, gcTime: 0 });
  const [backIn, setBackIn] = useState<number[]>([]);
  const fetch = trpc.backup.offsiteFetch.useMutation({
    onSuccess: () => {
      setHere(true);
      void utils.backup.get.invalidate();
    },
  });
  const restore = trpc.backup.restore.useMutation({
    onSuccess: r => {
      onClose();
      toast.success(t("settings.backup.restored"), { description: t("settings.backup.restoredHint", { safety: r.safety }) });
      setTimeout(() => window.location.reload(), 1200);
    },
    // Someone may have been turned off meanwhile: what becomes of the accounts is asked again.
    onError: () => void preview.refetch(),
  });
  const busy = fetch.isPending || restore.isPending;
  const failed = fetch.error ?? restore.error;
  const of = preview.data;
  const ask = of?.ask ?? null;
  const ready = !here || (of !== undefined && (!ask || of.owner || ask.some(a => a.owner && backIn.includes(a.id))));
  const go = () => (here ? restore.mutate({ name, ...(ask ? { stayOff: ask.filter(a => !backIn.includes(a.id)).map(a => a.id) } : {}) }) : fetch.mutate({ name }));

  return (
    <AlertDialog open onOpenChange={o => !o && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(here ? "settings.backup.restoreTitle" : "settings.backup.offsite.restoreTitle")}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-2 [overflow-wrap:anywhere]">
              <p>{t(here ? "settings.backup.restoreBody" : "settings.backup.offsite.restoreBody")}</p>
              {of && of.keptOff.length > 0 && <p>{t("settings.backup.keptOff", all(of.keptOff))}</p>}
              {of && of.oldPassword.length > 0 && <p>{t("settings.backup.oldPassword", all(of.oldPassword))}</p>}
              {of && of.ownerAgain.length > 0 && <p>{t("settings.backup.ownerAgain", all(of.ownerAgain))}</p>}
              {of && of.providersOff.length > 0 && <p>{t("settings.backup.providersOff", all(of.providersOff))}</p>}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {here && preview.isPending && <Skeleton className="h-12" />}
        {preview.error && <ErrorState message={errorText(preview.error)} onRetry={() => preview.refetch()} />}
        {ask && (
          <fieldset className="grid min-w-0 gap-2" disabled={busy}>
            <legend className="mb-2 text-body-sm font-medium">{t("settings.backup.askWho")}</legend>
            <p className="text-caption text-muted-foreground">{t("settings.backup.askWhy")}</p>
            {ask.map(a => (
              <label key={a.id} className="flex min-w-0 items-start gap-2 text-body-sm">
                <Checkbox className="icon-first-line" checked={backIn.includes(a.id)} onCheckedChange={on => setBackIn(on === true ? [...backIn, a.id] : backIn.filter(x => x !== a.id))} />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {a.name}
                  {a.owner && <span className="text-muted-foreground"> · {t("settings.users.roleName.owner")}</span>}
                </span>
              </label>
            ))}
            <Button variant="outline" size="sm" className="justify-self-start" onClick={() => setBackIn(ask.map(a => a.id))}>
              {t("settings.backup.askAll")}
            </Button>
          </fieldset>
        )}
        {failed && !busy && (
          <p role="alert" className="text-body-sm text-destructive [overflow-wrap:anywhere]">
            {t("settings.backup.restoreFailed", { message: failureText(failed) })}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={!ready || busy}
            onClick={e => {
              // It stays open until the server has answered.
              e.preventDefault();
              go();
            }}
          >
            {here ? t(busy ? "settings.backup.restoring" : "settings.backup.restore") : t(busy ? "settings.backup.offsite.downloading" : "settings.backup.offsite.download")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
