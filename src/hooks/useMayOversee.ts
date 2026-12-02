import { useAuth } from "@/hooks/useAuth";

/** Whether the account may see other people's issues (viewOthersIssues, held on the whole server or within a team). */
export function useMayOversee(): boolean {
  const { user } = useAuth();
  return !!user && (user.permissions.includes("viewOthersIssues") || (user.scopedPermissions ?? []).includes("viewOthersIssues"));
}
