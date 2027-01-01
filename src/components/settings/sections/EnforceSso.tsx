import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { namesList } from "@/components/chat/chatText";
import { personName } from "@/components/settings/personName";
import { t } from "@/i18n";

/** How many are named before "and N more". */
const NAMED = 5;

type Person = { displayName: string | null; username: string | null };
const said = (people: readonly Person[]) => ({ count: people.length, names: namesList(people.map(personName), NAMED) });

/**
 * Asked before single sign-on is enforced, when it would stop someone's coding agent or Outlook add-in:
 * password accounts whose keys count no more (api/agent/keys.ts, api/mail/addin.ts).
 */
export function EnforceSsoDialog({ open, agents, addins, onConfirm, onClose }: { open: boolean; agents: readonly Person[]; addins: readonly Person[]; onConfirm: () => void; onClose: () => void }) {
  return (
    <AlertDialog open={open} onOpenChange={o => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settings.sso.enforceAskTitle")}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-2 [overflow-wrap:anywhere]">
              {agents.length > 0 && <p>{t("settings.sso.enforceStops", said(agents))}</p>}
              {addins.length > 0 && <p>{t("settings.sso.enforceStopsOutlook", said(addins))}</p>}
              <p>{t("settings.sso.enforceAgain")}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{t("settings.sso.enforce")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
