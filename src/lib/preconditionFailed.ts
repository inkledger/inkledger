import type { QueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";

/**
 * A precondition the server refused (the connections gone, the AI turned off...): the lists it
 * names are read again. Only the AI's "off" (marked by the server) reads auth.me, where the admin's
 * switch reaches this page. Returns whether the error was one.
 */
export function onPreconditionFailed(queryClient: QueryClient, error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const data = error.data as { code?: string; aiRefusal?: string } | undefined;
  if (data?.code !== "PRECONDITION_FAILED") return false;
  void queryClient.invalidateQueries({ queryKey: [["connections", "list"]] });
  if (data.aiRefusal === "off") void queryClient.invalidateQueries({ queryKey: [["auth", "me"]] });
  return true;
}
