import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatPreview, type ChatFileView, type ChatMessageView, type ChatRef } from "@contracts/chat";
import { trpc } from "@/lib/trpc";
import { randomUUID } from "@/lib/randomId";
import { useLiveState } from "@/lib/liveEvents";
import { clearTyping, invalidateChats, useChatEvents, type ChatEvent } from "./chatLive";

/** A message on its way: shown at once, sent (and retried) with its nonce, so it is written once. */
export type PendingMessage = {
  nonce: string;
  body: string;
  refs: ChatRef[];
  files: ChatFileView[];
  replyToId?: number;
  state: "sending" | "failed";
  error?: string;
};

const newNonce = () => randomUUID();

/**
 * One message read again (edited, removed, a reaction, published): its new copy where it is loaded,
 * and the answers to it that are loaded say what it says now (as the server words a reply).
 */
export function patchOne(list: ChatMessageView[], m: ChatMessageView): ChatMessageView[] {
  if (!list.some((x) => x.id === m.id || x.replyTo?.id === m.id)) return list;
  return list.map((x) => {
    if (x.id === m.id) return m;
    if (x.replyTo?.id !== m.id) return x;
    return { ...x, replyTo: { id: m.id, authorId: m.authorId, preview: m.deleted ? "" : chatPreview(m.body, 120), deleted: m.deleted, ai: m.ai !== null } };
  });
}

/** Messages by id, oldest first, the newer copy of each winning. */
function merge(into: ChatMessageView[], add: ChatMessageView[]): ChatMessageView[] {
  if (add.length === 0) return into;
  const byId = new Map(into.map((m) => [m.id, m]));
  for (const m of add) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/**
 * One thread's messages, kept while it is open: the latest page first, earlier ones on demand,
 * newer ones as they are told (live) or every few seconds when the stream is down; what is sent
 * shows at once and is retried with the same nonce.
 */
export function useThreadMessages(threadId: number, focusId: number | null = null) {
  const utils = trpc.useUtils();
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [olderMore, setOlderMore] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<unknown>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const latest = useRef({ messages, threadId, status });
  useEffect(() => {
    latest.current = { messages, threadId, status };
  });

  /** Pages after `after` until there are no more (at most `max` pages), merged in. */
  const fetchNewer = useCallback(
    async (after: number, max: number) => {
      let at = after;
      for (let i = 0; i < max; i++) {
        const page = await utils.client.chat.messages.query({ threadId, after: at });
        if (latest.current.threadId !== threadId) return;
        setMessages((m) => merge(m, page.messages));
        if (!page.newerMore || page.messages.length === 0) break;
        at = page.messages.at(-1)!.id;
      }
    },
    [threadId, utils],
  );

  const load = useCallback(async () => {
    setStatus("loading");
    try {
      // A link to one message: the page around it (then newer ones as they come); else the latest.
      const page = await utils.client.chat.messages.query(focusId ? { threadId, around: focusId } : { threadId });
      if (latest.current.threadId !== threadId) return;
      setMessages(page.messages);
      setOlderMore(page.olderMore);
      if (focusId && page.newerMore) {
        await fetchNewer(page.messages.at(-1)?.id ?? 0, 20);
        if (latest.current.threadId !== threadId) return;
      }
      setStatus("ready");
      setError(null);
    } catch (e) {
      setError(e);
      setStatus("error");
    }
  }, [threadId, utils, focusId, fetchNewer]);

  useEffect(() => {
    setMessages([]);
    setPending([]);
    void load();
  }, [load]);

  /** What came after the newest one here. */
  const refreshNewer = useCallback(async () => {
    try {
      await fetchNewer(latest.current.messages.at(-1)?.id ?? 0, 10);
    } catch {
      // The next event or poll tries again.
    }
  }, [fetchNewer]);

  /** One message changed (edited, removed, a reaction): that one read again, when it is loaded here (or answered). */
  const refreshOne = useCallback(
    async (id: number) => {
      if (!latest.current.messages.some((m) => m.id === id || m.replyTo?.id === id)) return;
      try {
        const m = await utils.client.chat.message.query({ messageId: id });
        if (latest.current.threadId !== threadId || m.threadId !== threadId) return;
        setMessages((list) => patchOne(list, m));
      } catch {
        // Shown as it was until the next change.
      }
    },
    [threadId, utils],
  );

  const loadOlder = useCallback(async () => {
    const first = latest.current.messages[0]?.id;
    if (first === undefined) return;
    setLoadingOlder(true);
    try {
      const page = await utils.client.chat.messages.query({ threadId, before: first });
      if (latest.current.threadId !== threadId) return;
      setMessages((m) => merge(m, page.messages));
      setOlderMore(page.olderMore);
    } finally {
      setLoadingOlder(false);
    }
  }, [threadId, utils]);

  useChatEvents(
    useCallback(
      (e: ChatEvent) => {
        if (e.threadId !== threadId) return;
        if (e.change === "message") {
          clearTyping(threadId, e.by);
          void refreshNewer();
        } else if ((e.change === "edit" || e.change === "react") && e.messageId !== undefined) {
          void refreshOne(e.messageId);
          // A publish adds a line too.
          if (e.change === "edit") void refreshNewer();
        } else if (e.change === "members" || e.change === "state") void refreshNewer();
      },
      [threadId, refreshNewer, refreshOne],
    ),
  );

  // While the stream is down nothing is told: newer messages are asked for every few seconds.
  // The stream back (not its state at mount: the first page is loading then): catch up at once.
  const live = useLiveState();
  const wasLive = useRef(live);
  useEffect(() => {
    const back = live === "live" && wasLive.current !== "live";
    wasLive.current = live;
    if (back && latest.current.status === "ready") void refreshNewer();
    if (live === "live") return;
    const timer = setInterval(() => void refreshNewer(), 10_000);
    return () => clearInterval(timer);
  }, [live, refreshNewer]);
  // Back to the page: catch up at once.
  useEffect(() => {
    const now = () => document.visibilityState === "visible" && void refreshNewer();
    document.addEventListener("visibilitychange", now);
    return () => document.removeEventListener("visibilitychange", now);
  }, [refreshNewer]);

  const sendMutation = trpc.chat.send.useMutation();
  const sendOne = useCallback(
    async (p: PendingMessage) => {
      setPending((list) => list.map((x) => (x.nonce === p.nonce ? { ...x, state: "sending", error: undefined } : x)));
      try {
        const m = await sendMutation.mutateAsync({ threadId, body: p.body, refs: p.refs, fileIds: p.files.map((f) => f.id), replyToId: p.replyToId, clientNonce: p.nonce });
        setMessages((list) => merge(list, [m]));
        setPending((list) => list.filter((x) => x.nonce !== p.nonce));
        void invalidateChats(utils, threadId);
      } catch (e) {
        setPending((list) => list.map((x) => (x.nonce === p.nonce ? { ...x, state: "failed", error: e instanceof Error ? e.message : String(e) } : x)));
      }
    },
    [threadId, sendMutation, utils],
  );

  const send = useCallback(
    (draft: { body: string; refs: ChatRef[]; files: ChatFileView[]; replyToId?: number }) => {
      const p: PendingMessage = { ...draft, nonce: newNonce(), state: "sending" };
      setPending((list) => [...list, p]);
      void sendOne(p);
    },
    [sendOne],
  );
  const retry = useCallback((nonce: string) => {
    const p = pending.find((x) => x.nonce === nonce);
    if (p) void sendOne(p);
  }, [pending, sendOne]);
  const discard = useCallback((nonce: string) => setPending((list) => list.filter((x) => x.nonce !== nonce)), []);

  return useMemo(
    () => ({ messages, pending, olderMore, loadingOlder, status, error, reload: load, loadOlder, send, retry, discard, refreshNewer, refreshOne }),
    [messages, pending, olderMore, loadingOlder, status, error, load, loadOlder, send, retry, discard, refreshNewer, refreshOne],
  );
}

export type ThreadMessages = ReturnType<typeof useThreadMessages>;
