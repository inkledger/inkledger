import { useState } from "react";
import { ImageOff, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { formatBytes } from "@/lib/initials";
import { toastError } from "@/lib/errorText";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";

/**
 * Pictures taken out of an idea's text: kept (an undo brings them back) and counted toward the
 * caps until the user deletes them here. The button shows only when there are some.
 */
export function UnusedPictures() {
  const utils = trpc.useUtils();
  const unused = trpc.ideas.unusedFiles.useQuery(undefined, { staleTime: 60_000 });
  const [open, setOpen] = useState(false);
  const remove = trpc.ideas.removeUnusedFiles.useMutation({
    onSuccess: () => void utils.ideas.unusedFiles.invalidate(),
    onError: e => toastError(e),
  });
  const files = unused.data ?? [];
  if (files.length === 0 && !open) return null;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <ImageOff />
          {t("pages.ideas.unused.open", { count: files.length })}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("pages.ideas.unused.title")}</DialogTitle>
          <DialogDescription>{t("pages.ideas.unused.description", { size: formatBytes(total) })}</DialogDescription>
        </DialogHeader>
        {files.length === 0 ? (
          <p className="text-body-sm text-muted-foreground">{t("pages.ideas.unused.none")}</p>
        ) : (
          <ul className="grid max-h-[60vh] gap-1 overflow-y-auto overscroll-contain">
            {files.map(f => (
              <li key={f.id} className="flex items-center gap-3 rounded-md px-1 py-1">
                <img src={`/api/ideas/files/${f.id}`} alt="" loading="lazy" className="size-12 shrink-0 rounded object-cover" />
                <span className="grid min-w-0 flex-1">
                  <span className="truncate text-body-sm">{f.name}</span>
                  <span className="truncate text-caption text-muted-foreground">
                    {f.ideaTitle} · {formatBytes(f.size)}
                  </span>
                </span>
                <Button variant="ghost" size="icon" aria-label={t("pages.ideas.unused.delete", { name: f.name })} disabled={remove.isPending} onClick={() => remove.mutate({ ids: [f.id] })}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button variant="destructive" disabled={files.length === 0 || remove.isPending} onClick={() => remove.mutate({ ids: files.map(f => f.id) })}>
            {t("pages.ideas.unused.deleteAll", { count: files.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
