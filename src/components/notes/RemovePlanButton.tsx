import { useId, useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { WorkItemView } from "@contracts/work";
import { trpc } from "@/lib/trpc";
import { toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { planNames } from "./workLabels";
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

/**
 * Its author's "Remove plan", asked first. A plan a resolution implements stays (the server refuses
 * it too, 412, even for a resolution the author can't see): the button is off and says why when one
 * shows. Removed, the issue's note is shown (`done`), and the plans open again without it are named.
 */
export function RemovePlanButton({ item, label, resolved, done }: { item: WorkItemView; label: string; resolved: boolean; done: () => void }) {
  const [open, setOpen] = useState(false);
  const whyId = useId();
  const utils = trpc.useUtils();
  const remove = trpc.work.remove.useMutation({
    onSuccess: async ({ reopened }) => {
      toast.success(t("pages.notes.work.planRemoved", { plan: label }), reopened.length ? { description: t("pages.notes.work.plansReopened", { plans: planNames(reopened).join(", ") }) } : undefined);
      done();
      utils.work.item.setData({ id: item.id }, undefined);
      await Promise.all([utils.work.tree.invalidate(), utils.work.issue.invalidate()]);
    },
    onError: (error: unknown) => toastError(error),
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" className="text-danger" disabled={resolved || remove.isPending} aria-describedby={resolved ? whyId : undefined} onClick={() => setOpen(true)}>
        <Trash2 />
        {t("pages.notes.work.removePlan")}
      </Button>
      {resolved && (
        <p id={whyId} className="text-caption text-muted-foreground">
          {t("pages.notes.work.removeBlocked")}
        </p>
      )}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("pages.notes.work.removeTitle", { plan: label })}</AlertDialogTitle>
            <AlertDialogDescription>{t("pages.notes.work.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction destructive disabled={remove.isPending} onClick={() => remove.mutate({ id: item.id })}>
              {t("pages.notes.work.removePlan")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
