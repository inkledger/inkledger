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

type Accounts = { keptOff: string[]; oldPassword: string[]; ownerAgain: string[] };
const anyone = (a: Accounts) => a.keptOff.length + a.oldPassword.length + a.ownerAgain.length > 0;
/** Every name: whoever restores answers for each. */
const all = (names: string[]) => ({ names: namesList(names, names.length) });

/** What a restore does of the accounts: who stays off, whose password is the old one, who is an owner again. */
function WhatBecomes({ of }: { of: Accounts }) {
  return (
    <>
      {of.keptOff.length > 0 && <p>{t("settings.backup.keptOff", all(of.keptOff))}</p>}
      {of.oldPassword.length > 0 && <p>{t("settings.backup.oldPassword", all(of.oldPassword))}</p>}
      {of.ownerAgain.length > 0 && <p>{t("settings.backup.ownerAgain", all(of.ownerAgain))}</p>}
    </>
  );
}

/**
 * Asked before a backup is restored: a saved one says first what becomes of its accounts, and asks who gets
 * back in when this server can't know who was turned off since. An off-site copy says it after: it isn't here yet.
 */
export function RestoreBackupDialog({ name, offsite = false, onClose }: { name: string; offsite?: boolean; onClose: () => void }) {
  const preview = trpc.backup.restorePreview.useQuery({ name }, { enabled: !offsite, retry: false, staleTime: 0, gcTime: 0 });
  const [backIn, setBackIn] = useState<number[]>([]);
  const [done, setDone] = useState<(Accounts & { safety: string }) | null>(null);
  const reload = () => window.location.reload();
  const outcome = {
    onSuccess: (r: Accounts & { safety: string }) => {
      if (offsite && anyone(r)) return setDone(r);
      onClose();
      toast.success(t("settings.backup.restored"), { description: t("settings.backup.restoredHint", { safety: r.safety }) });
      setTimeout(reload, 1200);
    },
    onError: (e: unknown) => {
      onClose();
      toast.error(t("settings.backup.restoreFailed", { message: failureText(e) }));
    },
  };
  const saved = trpc.backup.restore.useMutation(outcome);
  const copy = trpc.backup.offsiteRestore.useMutation(outcome);
  const busy = saved.isPending || copy.isPending;
  const ask = preview.data?.ask ?? null;
  const ready = offsite || (preview.data !== undefined && (!ask || ask.some(a => a.owner && backIn.includes(a.id))));
  const go = () => (offsite ? copy.mutate({ name }) : saved.mutate({ name, ...(ask ? { stayOff: ask.filter(a => !backIn.includes(a.id)).map(a => a.id) } : {}) }));

  if (done)
    return (
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.backup.restored")}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="grid gap-2 [overflow-wrap:anywhere]">
                <WhatBecomes of={done} />
                <p>{t("settings.backup.restoredHint", { safety: done.safety })}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction onClick={reload}>{t("settings.backup.reload")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  return (
    <AlertDialog open onOpenChange={o => !o && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(offsite ? "settings.backup.offsite.restoreTitle" : "settings.backup.restoreTitle")}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-2 [overflow-wrap:anywhere]">
              <p>{t(offsite ? "settings.backup.offsite.restoreBody" : "settings.backup.restoreBody")}</p>
              {preview.data && <WhatBecomes of={preview.data} />}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!offsite && preview.isPending && <Skeleton className="h-12" />}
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
            {busy ? t("settings.backup.restoring") : t("settings.backup.restore")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
