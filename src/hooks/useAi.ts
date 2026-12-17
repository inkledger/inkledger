import type { AiFeature, AiRefusal, PayMode } from "@contracts/ai";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";

/** What the page knows of one AI feature for the signed-in person (docs/work/ai-layer.md §2, Client). */
export type AiUse = {
  /** The account may use it (useAi and its AI policy), from auth.me: false draws nothing at all. */
  allowed: boolean;
  /** It runs now (the server's switch, a provider, a way to pay): false keeps today's "model off" state. */
  available: boolean;
  /** How it would run now, or null. */
  payMode: PayMode | null;
  /** Whether what it sends leaves the network (never before batch 5). */
  leavesNetwork: boolean;
  /** Why it doesn't run now, or null (also while unknown, or when the server couldn't be asked). */
  refusal: AiRefusal | null;
  /** The server hasn't said yet. */
  loading: boolean;
};

/**
 * ai.status, one shared query for every caller: what each feature runs on now. It never throws
 * at the page: a failed answer is "not available" (offline, a server without it).
 */
export function useAiStatus(enabled = true) {
  const { user } = useAuth();
  return trpc.ai.status.useQuery(undefined, { staleTime: 60_000, retry: false, enabled: enabled && !!user });
}

/** Whether the account may use `feature` (permission and policy): read at once from auth.me, no request. */
export function useAiAllowed(feature: AiFeature): boolean {
  // A user read before the server said it (an older build's cache): nothing allowed.
  return useAuth().user?.ai?.features[feature] ?? false;
}

/** Whether the server's AI switch is on, as auth.me last said (an older server says nothing: on). */
export function useAiEnabled(): boolean {
  return useAuth().user?.ai?.enabled !== false;
}

/** One feature: allowed (auth.me, synchronous) and available (ai.status), kept apart. */
export function useAi(feature: AiFeature): AiUse {
  const allowed = useAiAllowed(feature);
  const status = useAiStatus(allowed);
  const state = allowed ? status.data?.features[feature] : undefined;
  const ready = state !== undefined && "payMode" in state ? state : null;
  return {
    allowed,
    available: ready !== null,
    payMode: ready?.payMode ?? null,
    leavesNetwork: ready?.leavesNetwork ?? false,
    refusal: state !== undefined && "refusal" in state ? state.refusal : null,
    loading: allowed && status.isPending && !status.isError,
  };
}
