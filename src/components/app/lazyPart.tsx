import { Component, lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { toast } from "sonner";
import { ErrorBoundary } from "@/components/app/ErrorBoundary";
import { t } from "@/i18n";
import { englishReady } from "@contracts/i18n";

const partFailures = new WeakSet<object>();

/**
 * Whether a failed import was a part's (main.tsx asks once the import has settled). A part's
 * failure (offline, a redeploy) must not reload the page by itself: it shows where the part
 * opens. Told by the failure itself, never by timing: a page's chunk failing meanwhile still
 * reloads.
 */
export const isPartFailure = (e: unknown): boolean => typeof e === "object" && e !== null && partFailures.has(e);

/** Claims a failed import as a part's: shown where it was needed, never a reload of the whole page. */
export function claimPartFailure(e: unknown): void {
  if (typeof e === "object" && e !== null) partFailures.add(e);
}

/** How long after the page's load the parts are fetched: never competing with the page's own content. */
const AFTER_LOAD_MS = 1500;

/** After start, once the page has loaded and shown its content, when the browser is free. */
function whenIdle(run: () => void) {
  if (typeof window === "undefined") return;
  const idle = () => {
    if ("requestIdleCallback" in window) window.requestIdleCallback(run, { timeout: 5000 });
    else run();
  };
  const later = () => setTimeout(idle, AFTER_LOAD_MS);
  if (document.readyState === "complete") later();
  else window.addEventListener("load", later, { once: true });
}

/**
 * A part of the shell drawn only on demand (a dialog's body), kept out of the first
 * load: its code is fetched when the browser is free after start, so opening it is
 * still immediate. If its code never arrives (a redeploy, the network), the error
 * card shows in its place with "Reload", never instead of the whole app. As for a page,
 * only a reload fetches it again: the browser keeps a module that failed to load.
 */
/** Said once however many parts failed: the page works, a reload fetches them again. */
let toldMissing = false;

/**
 * A part always mounted in the shell (it draws only when asked): code that never arrived draws
 * nothing there, never a card under the app, and says so once with "Reload". Any other error
 * goes on to the error card as for every part.
 */
class QuietPart extends Component<{ children: ReactNode }, { missing: boolean; error: unknown }> {
  state = { missing: false, error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return isPartFailure(error) ? { missing: true, error: null } : { missing: false, error };
  }
  componentDidCatch(error: unknown) {
    if (!isPartFailure(error) || toldMissing) return;
    toldMissing = true;
    toast.error(t("ui.error.title"), { description: t("ui.error.body"), action: { label: t("ui.error.reload"), onClick: () => window.location.reload() }, duration: Infinity });
  }
  render() {
    if (this.state.error) throw this.state.error instanceof Error ? this.state.error : new Error(t("ui.error.unknown"));
    return this.state.missing ? null : this.props.children;
  }
}

export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>, opts: { quiet?: boolean } = {}): ComponentType<P> {
  let pending: Promise<{ default: ComponentType<P> }> | undefined;
  // Its code once here: drawn as is. React.lazy suspends on its first render however long
  // the code has been here, and then holds the content back ~300 ms after the fallback.
  let loaded: ComponentType<P> | undefined;
  // With the rest of English (a part may say a settings' or a server's text): fetched at start already.
  const fetchOnce = () =>
    (pending ??= Promise.all([load(), englishReady()]).then(([c]) => c).then(
      c => ((loaded = c), { default: c }),
      (e: unknown) => {
        claimPartFailure(e);
        throw e;
      },
    ));
  const Lazy = lazy(fetchOnce);
  whenIdle(() => void fetchOnce().catch(() => {}));
  function Part(props: P) {
    // Chosen once per mount: a body that switched from Lazy to the code itself would remount,
    // losing what was typed in it.
    const [Body] = useState<ComponentType<P>>(() => loaded ?? Lazy);
    // The fallback draws nothing; it marks the part as still coming (React holds the content back a while
    // even with its code here), for whoever waits for the page to be complete (the e2e harness's atRest).
    const body = (
      <Suspense fallback={<span hidden data-loading="" />}>
        <Body {...props} />
      </Suspense>
    );
    return <ErrorBoundary>{opts.quiet ? <QuietPart>{body}</QuietPart> : body}</ErrorBoundary>;
  }
  return Part;
}
