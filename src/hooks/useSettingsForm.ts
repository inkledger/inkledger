import { failureText } from "@/lib/errorText";
import { useIsMutating } from "@tanstack/react-query";
import { getMutationKey } from "@trpc/react-query";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { t } from "@/i18n";

export type SettingsData = {
  timerAlertMinutes: number;
  notifyEnabled: number;
  idleMinutes: number;
  overlapPolicy: "warn" | "block";
  shareLinkMinutes: number;
  agentCommand: string;
};
export type SettingsPatch = Partial<SettingsData>;

/** The newest settings save started (any section, any form): only its answer is written to the cache. */
let lastSave = 0;

/** What a save needs of the cached settings (tRPC's utils.settings.get). */
type SettingsCache<V> = {
  cancel(): Promise<unknown>;
  getData(): V | undefined;
  setData(input: undefined, next: V): unknown;
  invalidate(): Promise<unknown>;
};
/** The settings as the cache holds them. */
type CachedSettings<U extends { settings: { get: { getData(): unknown } } }> = NonNullable<ReturnType<U["settings"]["get"]["getData"]>> & Record<string, unknown>;
type SaveContext<V> = { previous: V | undefined; seq: number };

/**
 * A settings save that shows at once: the field changes in the cache as it is sent (a switch's
 * true/false as the stored 1/0). Only the newest save writes its answer, or puts back what was
 * there when refused; a save that failed or answered behind a later one reads the settings again,
 * so the cache never keeps a value the server doesn't hold.
 */
export function optimisticSettings<V extends Record<string, unknown>>(cache: SettingsCache<V>, o: { savedToast?: boolean } = {}) {
  return {
    onMutate: async (vars: object): Promise<SaveContext<V>> => {
      await cache.cancel();
      const previous = cache.getData();
      if (previous) {
        const known: Record<string, unknown> = previous;
        const patch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(vars)) {
          if (v === undefined || !(k in known)) continue;
          const was = known[k];
          if (typeof was === "number" && typeof v === "boolean") patch[k] = v ? 1 : 0;
          else if (typeof was === typeof v) patch[k] = v;
        }
        cache.setData(undefined, Object.assign({ ...previous }, patch));
      }
      return { previous, seq: ++lastSave };
    },
    // An earlier save answering late (done on the server before a later choice) would take that choice
    // back, and with it a radio tile's checked state and focus (CI, e2e/themes.test.mjs).
    onSuccess: (data: V, _vars: object, ctx: SaveContext<V> | undefined) => {
      if (ctx?.seq === lastSave) cache.setData(undefined, data);
      if (o.savedToast) toast.success(t("ui.settingsForm.saved"));
    },
    onError: (e: unknown, _vars: object, ctx: SaveContext<V> | undefined) => {
      if (ctx?.seq === lastSave && ctx.previous) cache.setData(undefined, ctx.previous);
      toast.error(t("ui.settingsForm.failed", { message: failureText(e) }));
    },
    onSettled: (_data: V | undefined, e: unknown, _vars: object, ctx: SaveContext<V> | undefined) => {
      if (e || ctx?.seq !== lastSave) void cache.invalidate();
    },
  };
}

/**
 * The user's settings and `persist(patch)`: optimistic, so a field never
 * flips back while saving; every field saves itself (no "Save").
 */
export function useSettingsForm() {
  const utils = trpc.useUtils();
  const query = trpc.settings.get.useQuery();
  const update = trpc.settings.update.useMutation(optimisticSettings<CachedSettings<typeof utils>>(utils.settings.get, { savedToast: true }));
  return { query, data: query.data, persist: (patch: SettingsPatch) => update.mutate(patch) };
}

/** A settings switch or choice that shows at once (see optimisticSettings); only the settings are read again, never the page. */
export function useSettingsSave() {
  const utils = trpc.useUtils();
  return trpc.settings.update.useMutation(optimisticSettings<CachedSettings<typeof utils>>(utils.settings.get));
}

/** A settings save is in flight (any section): the header says so. */
export function useSettingsSaving(): boolean {
  return useIsMutating({ mutationKey: getMutationKey(trpc.settings.update) }) > 0;
}
