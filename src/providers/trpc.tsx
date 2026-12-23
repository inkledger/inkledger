import type { AppRouter } from "../../api/router";
import { httpBatchLink, splitLink, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { eventsOf } from "@/modules/appEvents";
import {
  HydrationBoundary,
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  type DehydratedState,
} from "@tanstack/react-query";
import superjson from "superjson";
import { useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { currentLocale } from "@/i18n";
import { clientId, deviceId } from "@/lib/device";
import { pageQueriesOf } from "@/lib/pageQueries";
import { restartFirstReads } from "@/lib/firstReads";
import { logFault } from "@/lib/errorText";
import { onPreconditionFailed } from "@/lib/preconditionFailed";
import { APP_BUILD_CHANGED, APP_BUILD_HEADER } from "@contracts/appBuild";
import { buildRefused, pageBuild } from "@/lib/updateGate";
import { lazyDemoLink } from "@/demo/lazyLink";
import { reloadIfCanaryOff } from "@/lib/canaryOff";
import { inTurn, multiplexed, READS_AT_ONCE, TRACKER_READS } from "@/lib/trackerReads";

/**
 * The server runs a newer build: reload once to get it (the service worker
 * updated first, so the shell isn't served from its cache). A second
 * refusal of the same build doesn't loop: the page stays, and asks
 * /api/version again, whose answer offers the reload (UpdateBanner).
 */
function reloadForNewBuild(error: unknown): boolean {
  if (!(error instanceof TRPCClientError) || error.message !== APP_BUILD_CHANGED) return false;
  const key = "ikl-build-reload";
  try {
    if (sessionStorage.getItem(key) === pageBuild) {
      buildRefused.set(buildRefused.get() + 1);
      return true;
    }
    sessionStorage.setItem(key, pageBuild ?? "");
  } catch {
    // storage unavailable: reload anyway (at worst once more)
  }
  void (async () => {
    try {
      await (await navigator.serviceWorker?.getRegistration())?.update();
    } catch {
      // no service worker: a plain reload
    }
    location.reload();
  })();
  return true;
}

function isUnauthorized(error: unknown): boolean {
  return (
    error instanceof TRPCClientError &&
    (error.data as { code?: string } | undefined)?.code === "UNAUTHORIZED"
  );
}

/** Session expiry and tracker failures update only this browser's/request's cache. */
function onAuthError(queryClient: QueryClient, error: unknown, queryKey?: readonly unknown[]) {
  if (reloadForNewBuild(error)) return;
  if (onPreconditionFailed(queryClient, error)) return;
  if (!isUnauthorized(error)) return;
  const isMeQuery = Array.isArray(queryKey?.[0]) && (queryKey[0] as unknown[]).join(".") === "auth.me";
  if (isMeQuery) return;
  queryClient.setQueriesData({ queryKey: [["auth", "me"]] }, null);
}

/** Each mutation the server answered tells the module host what happened (WP-17). */
const appEventsLink: TRPCLink<AppRouter> = () => ({ op, next }) =>
  observable(observer =>
    next(op).subscribe({
      next(result) {
        if (op.type === "mutation") {
          if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("workspace:mutation-result", { detail: { path: op.path, succeeded: result.result.type === "data" } }));
          try {
            eventsOf(op.path, op.input, result.result.type === "data" ? result.result.data : undefined);
          } catch (e) {
            console.warn(`[app events] ${String(e)}`);
          }
        }
        observer.next(result);
      },
      error: err => {
        if (op.type === "mutation" && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("workspace:mutation-result", { detail: { path: op.path, succeeded: false } }));
        observer.error(err);
      },
      complete: () => observer.complete(),
    })
  );

async function apiFetch(input: RequestInfo | URL | string, init?: RequestInit): Promise<Response> {
  const res = await globalThis.fetch(input, { ...(init ?? {}), credentials: "include" });
  // A canary switched off: the page reloads into its notice instead of showing errors.
  reloadIfCanaryOff(res);
  return res;
}

const api = {
  url: "/api/trpc",
  transformer: superjson,
  headers: () => ({ "x-locale": currentLocale(), "x-device-id": deviceId(), "x-client-id": clientId(), ...(pageBuild ? { [APP_BUILD_HEADER]: pageBuild } : {}) }),
};

/** Our own reads and every write in batches; each read of a tracker on its own, shown as soon as it answers. */
const apiLink = (): TRPCLink<AppRouter> =>
  splitLink({
    condition: op => op.type === "query" && TRACKER_READS.has(op.path),
    true: httpBatchLink({ ...api, maxItems: 1, fetch: inTurn(READS_AT_ONCE, apiFetch, multiplexed) }),
    false: httpBatchLink({ ...api, fetch: apiFetch }),
  });

function createTRPCContext(existing?: QueryClient) {
  const queryClient: QueryClient = existing ?? new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        logFault(error);
        onAuthError(queryClient, error, query.queryKey);
      },
    }),
    mutationCache: new MutationCache({
      onError: error => onAuthError(queryClient, error),
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: (count, error) => !isUnauthorized(error) && count < 1,
      },
    },
  });
  restartFirstReads(queryClient);
  if (typeof window !== "undefined") pageQueriesOf(queryClient);
  const trpcClient = trpc.createClient({
    links: [
      appEventsLink,
      // The static demo answers in the page (src/demo); the app's build drops this branch.
      import.meta.env.VITE_DEMO ? lazyDemoLink() : apiLink(),
    ],
  });
  return { queryClient, trpcClient };
}

export type TRPCContext = ReturnType<typeof createTRPCContext>;

const browserContext = typeof document === "undefined" ? undefined : createTRPCContext();

export function TRPCProvider({ children, context, dehydratedState }: { children: ReactNode; context?: TRPCContext; dehydratedState?: DehydratedState }) {
  const [current] = useState(() => context ?? browserContext ?? createTRPCContext());
  return (
    <trpc.Provider client={current.trpcClient} queryClient={current.queryClient}>
      <QueryClientProvider client={current.queryClient}>
        <HydrationBoundary state={dehydratedState ?? null}>{children}</HydrationBoundary>
      </QueryClientProvider>
    </trpc.Provider>
  );
}
