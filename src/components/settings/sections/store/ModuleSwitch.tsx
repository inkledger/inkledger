import { toastError } from "@/lib/errorText";
import { toast } from "sonner";
import type { ModuleStatus } from "@contracts/modules";
import { trpc } from "@/lib/trpc";
import { currentLocale, t } from "@/i18n";
import { Switch } from "@/components/ui/switch";
import { useRef } from "react";
import { tellEnabled } from "@/modules/enabledSignals";
import { useStoreAccess } from "./access";

/** Turns one installed, working module off or on for this user (on every device). */
export function ModuleSwitch({ moduleId, name, installed }: { moduleId: string; name: string; installed: ModuleStatus | null }) {
  const utils = trpc.useUtils();
  const self = useRef<HTMLButtonElement>(null);
  const list = trpc.modules.list.useQuery().data;
  const off = list?.off ?? [];
  // One's own switch for a module granted to them (a Store manager has one for each).
  const { manage } = useStoreAccess();
  const mine = manage || (list?.granted.includes(moduleId) ?? false);
  const set = trpc.modules.setEnabled.useMutation({
    onSuccess: r => {
      // One backdrop at a time: the ones it replaced are named.
      const others = r.switchedOff.map(id => list?.modules.find(m => m.id === id)?.name[currentLocale() === "it" ? "it" : "en"] ?? id).join(", ");
      toast.success(others ? t("settings.store.switch.backdropOn", { name, others }) : t(r.enabled ? "settings.store.switch.on" : "settings.store.switch.off", { name }));
      // On from its card: the module may come out of it.
      if (r.enabled) tellEnabled(moduleId, self.current);
      void utils.modules.list.invalidate();
    },
    onError: e => toastError(e),
  });
  if (installed?.state !== "active" || !mine) return null;
  const on = !off.includes(moduleId);
  return (
    <Switch
      ref={self}
      checked={on}
      disabled={set.isPending}
      aria-label={t("settings.store.switch.label", { name })}
      title={t(on ? "settings.store.switch.hintOn" : "settings.store.switch.hintOff")}
      onCheckedChange={enabled => set.mutate({ id: moduleId, enabled })}
    />
  );
}
