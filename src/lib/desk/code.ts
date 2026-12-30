import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { CODE_ROOT, type CodeSources } from "@contracts/code";
import { DESK_CHAT_REACH_PATH, DESK_CODE_TOOLS, type DeskChatReach, type DeskChatToolCall, type DeskCodeTool, type DeskRepo } from "@contracts/deskChat";
import { deskIssues, paneId, type ReadableSlot } from "@contracts/desk";
import { currentLocale, t } from "@/i18n";

/**
 * The code the Desk chat can reach (docs/work/desk.md): the repositories this server keeps that are
 * open to the person, the ones of the shown issues' projects first. The server decides which, at each
 * reading (reading.ts); here only what the panel shows of it.
 */

export type CodeReach = {
  loading: boolean;
  /** It couldn't be asked. */
  failed: boolean;
  model: DeskChatReach["model"] | null;
  issues: DeskChatReach["issues"];
  repos: DeskRepo[];
  /** Why none can be read, and the same in words (null: they can). */
  reason: CodeSources["reason"];
  message: string | null;
  tools: DeskCodeTool[];
  /** The model reads with tools; the page searches for it (no tool support); no code. */
  mode: "tools" | "found" | "none";
};

async function fetchReach(panes: readonly ReadableSlot[]): Promise<DeskChatReach> {
  const res = await fetch(DESK_CHAT_REACH_PATH, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", "x-locale": currentLocale() },
    body: JSON.stringify({ panes }),
  });
  if (!res.ok) throw new Error(String(res.status));
  // The server's own answer (contracts/deskChat.ts).
  return (await res.json()) as DeskChatReach;
}

/** What the chat can reach for the issues on the desk. */
export function useCodeReach(panes: readonly ReadableSlot[]): CodeReach {
  const shown = deskIssues({ panes }).map(paneId);
  const reach = useQuery({ queryKey: ["desk-chat-reach", shown], queryFn: () => fetchReach(panes), staleTime: 60_000, enabled: shown.length > 0 });
  const loading = reach.isPending && shown.length > 0;
  return useMemo(() => {
    const model = reach.data?.model ?? null;
    const repos = reach.data?.code.repositories ?? [];
    const readable = repos.length > 0 && model?.on === true;
    return {
      loading,
      failed: reach.isError,
      model,
      issues: reach.data?.issues ?? [],
      repos,
      reason: reach.data?.code.reason ?? null,
      message: reach.data?.code.message ?? null,
      tools: readable ? [...DESK_CODE_TOOLS] : [],
      mode: !readable ? "none" : model.tools ? "tools" : "found",
    };
  }, [reach.data, reach.isError, loading]);
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
/** A path as the panel shows it: without the root every repository is under, its middle left out when long. */
const shortPath = (path: string) => {
  const parts = (path.startsWith(CODE_ROOT) ? path.slice(CODE_ROOT.length) : path).split("/").filter(Boolean);
  return parts.length > 4 ? `${parts[0]}/${parts[1]}/…/${parts[parts.length - 1]}` : parts.join("/");
};
const filesOf = (a: Record<string, unknown>): string[] =>
  Array.isArray(a.files) ? a.files.flatMap((f: unknown) => (typeof f === "object" && f !== null ? filesOf(f as Record<string, unknown>) : [])) : [str(a.file_path) || str(a.path)].filter(Boolean);

/** What a step does, in a few words ("Searching “inventario” in shop"). */
export function describeCall(call: DeskChatToolCall): string {
  const a = call.arguments;
  const where = shortPath(str(a.path));
  switch (call.name) {
    case "code_glob":
      return where ? t("pages.deskChat.step.find", { pattern: str(a.pattern), where }) : t("pages.deskChat.step.findAll", { pattern: str(a.pattern) });
    case "code_grep":
      return where ? t("pages.deskChat.step.grep", { query: str(a.pattern), where }) : t("pages.deskChat.step.grepAll", { query: str(a.pattern) });
    case "code_read":
      return t("pages.deskChat.step.read", { path: filesOf(a).map(shortPath).join(", ") });
    case "code_git": {
      const repo = shortPath(str(a.repo));
      return repo ? t("pages.deskChat.step.git", { command: str(a.command), where: repo }) : t("pages.deskChat.step.gitAll", { command: str(a.command) });
    }
  }
}
