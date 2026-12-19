import { useSyncExternalStore } from "react";

const isHigh = () => document.documentElement.dataset.contrast === "high";
const subscribe = (changed: () => void) => {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-contrast"] });
  return () => watch.disconnect();
};

/** Whether the high-contrast look is on now (`data-contrast` on <html>, set by applyTheme and the system's setting). */
export function useHighContrast(): boolean {
  return useSyncExternalStore(subscribe, isHigh, () => false);
}
