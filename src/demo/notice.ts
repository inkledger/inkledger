// The demo says what it is once the app is live: fictional data, nothing sent anywhere, a way back
// to its start and to the full app (Codespaces). The app's own toaster draws it.
import { toast } from "sonner";
import { t } from "@contracts/i18n";
import { resetDemoChanges } from "./overlay";

/** The full app on the visitor's own Codespaces quota (the repository's dev container). */
export const CODESPACES_URL = "https://codespaces.new/inkledger/inkledger?quickstart=1";

function show(): void {
  toast(t("ui.demo.notice"), {
    id: "demo-notice",
    duration: Infinity,
    action: { label: t("ui.demo.tryFull"), onClick: () => window.open(CODESPACES_URL, "_blank", "noopener") },
    cancel: {
      label: t("ui.demo.reset"),
      onClick: () => {
        resetDemoChanges();
        window.location.reload();
      },
    },
  });
}

/** Shown once the app has taken the page over (<html data-live>, set by main.tsx). */
export function showDemoNotice(): void {
  const root = document.documentElement;
  if (root.hasAttribute("data-live")) return show();
  const watch = new MutationObserver(() => {
    if (!root.hasAttribute("data-live")) return;
    watch.disconnect();
    show();
  });
  watch.observe(root, { attributes: true, attributeFilter: ["data-live"] });
}
