import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { namesList } from "@/components/chat/chatText";
import { personName } from "@/components/settings/personName";
import { t } from "@/i18n";

/** How many are named before "and N more". */
const NAMED = 5;

/**
 * Asked before single sign-on is enforced, when it would stop someone's coding agent (`people`:
 * password accounts whose agent keys count no more, api/agent/keys.ts).
 */
export function EnforceSsoDialog({ open, people, onConfirm, onClose }: { open: boolean; people: readonly { displayName: string | null; username: string | null }[]; onConfirm: () => void; onClose: () => void }) {
  return (
    <AlertDialog open={open} onOpenChange={o => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settings.sso.enforceAskTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">{t("settings.sso.enforceStops", { count: people.length, names: namesList(people.map(personName), NAMED) })}</AlertDialogDescription>
          <p className="text-body-sm text-muted-foreground">{t("settings.sso.enforceAgain")}</p>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{t("settings.sso.enforce")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
