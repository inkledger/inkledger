import "./zodJitless";
import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "./index.css";
import { TRPCProvider } from "@/providers/trpc";
import App from "./App.tsx";
import { firstPage } from "@/lib/firstPage";
import { installNativeShell, isNative } from "@/lib/native";
import { isPartFailure } from "@/components/app/lazyPart";
import { currentLocale, englishReady, LOCALES, loadLocale } from "@contracts/i18n";
import { readSSRState } from "@/ssrState";
import { SSRClockProvider } from "@/ssrClock";
import { dayKey } from "@contracts/time";
import { pageBuild, serviceWorkerUrl } from "@/lib/serviceWorker";
import { holdClicksFromStart } from "@/lib/workspace/flowClick";
import { holdCommandPaletteShortcut } from "@/lib/commandPalette";
import { appPath } from "@/lib/appPath";


// After a redeploy, lazy chunks of the old build are gone (404): reload to
// pick up the new index.html. At most once every 10 s, so a chunk that is
// really broken cannot loop; past that, the ErrorBoundary takes over.
const PRELOAD_RELOAD_KEY = "ikl-preload-reload";
window.addEventListener("vite:preloadError", event => {
  const failure: unknown = (event as Event & { payload?: unknown }).payload;
  // Decided once the import has settled (after its promise callbacks): a dialog's part
  // claims its own failure, which shows in the dialog; anything else reloads the page.
  setTimeout(() => {
    if (isPartFailure(failure)) return;
    try {
      const last = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY)) || 0;
      if (Date.now() - last < 10_000) return;
      sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(Date.now()));
    } catch {
      return; // no storage: no loop guard, so never auto-reload
    }
    window.location.reload();
  }, 0);
});

installNativeShell();
// The floating widget (/widget, the native app's always-on-top window) is no page of the shell: no
// FlowMap, no palette, no service worker of its own.
const widget = appPath().startsWith("/widget");
// Before anything can be clicked: FlowMap counts the first clicks too, made before its layout loads.
if (!widget) {
  holdClicksFromStart();
  holdCommandPaletteShortcut();
}
const ssr = readSSRState();
/** The static demo lives under a path (vite.demo.config.ts); the app at the root. */
const ROUTER_BASE = import.meta.env.BASE_URL.replace(/\/$/, "") || undefined;

// The chosen language's texts before the first paint (English is in the bundle; another one
// comes on demand), then the others while idle (a name in another language is recognized), with
// the rest of English (contracts/i18n/client.ts). Over the server's markup, the first page's code
// too: hydrated with it, that markup takes clicks at once (a page still loading would keep the
// whole app without handlers, clicks lost).
void Promise.all([loadLocale(currentLocale()).catch(() => undefined), ssr ? firstPage.loaded() : undefined])
  .finally(() => {
    render();
    const rest = () => {
      void englishReady().catch(() => undefined);
      LOCALES.forEach(l => void loadLocale(l).catch(() => undefined));
    };
    if ("requestIdleCallback" in window) window.requestIdleCallback(rest);
    else setTimeout(rest, 2000);
  });

const render = () => {
  const root = document.getElementById("root")!;
  const tree = (
    <StrictMode>
      <BrowserRouter basename={ROUTER_BASE}>
        <SSRClockProvider now={ssr?.now ?? null}>
          <TRPCProvider dehydratedState={ssr?.dehydratedState}>
            <App />
          </TRPCProvider>
        </SSRClockProvider>
      </BrowserRouter>
    </StrictMode>
  );
  const sameDay = ssr?.day === dayKey(new Date()) && ssr.timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (ssr && root.hasChildNodes() && ssr.locale === currentLocale() && sameDay && !isNative()) {
    hydrateRoot(root, tree, { onRecoverableError: error => console.error("[hydration]", error) });
  } else {
    root.replaceChildren();
    createRoot(root).render(tree);
  }
};

// Installable app (PWA). Only in production: the dev server must stay uncached.
// Not in the native app: its window loads the server live, no offline shell.
if (import.meta.env.PROD && !import.meta.env.VITE_DEMO && !isNative() && !widget && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(serviceWorkerUrl(pageBuild()));
  });
}
