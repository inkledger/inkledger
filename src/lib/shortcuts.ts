import { useSyncExternalStore } from "react";
import { APPLE } from "@/lib/dom";
import { shortcutGroups, type ShortcutGroup, type ShortcutOptions } from "@contracts/shortcutList";

/**
 * Every keyboard shortcut of the app (source for the "?" help dialog); "p" while the pinboard lives somewhere, "d" the TODO list,
 * "a" while the account may use the Desk's chat, and the running modules' commands (`modules`, labelled already) under each module's name.
 * The list itself is shared with the public site (contracts/shortcutList.ts).
 */
export function shortcuts(options: Omit<ShortcutOptions, "apple"> = {}): ShortcutGroup[] {
  return shortcutGroups({ ...options, apple: APPLE });
}

let open = false;
const listeners = new Set<() => void>();

export const shortcutsHelp = {
  set: (value: boolean) => {
    open = value;
    listeners.forEach(l => l());
  },
};

export function useShortcutsHelpOpen(): boolean {
  return useSyncExternalStore(
    l => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => open,
    () => open
  );
}
