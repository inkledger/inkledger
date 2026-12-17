import { isNative, showNativeWindow } from "@/lib/native";

/** A new issue as an approved create answers it (api/agent/writeRequests.ts runner.create). */
export type CreatedIssue = { key: string; url: string | null; appPath: string | null };

/** What an approved create's result says of the new issue, or null when it isn't one (an older server: no appPath). */
export function createdIssueOf(result: unknown, fallbackKey = ""): CreatedIssue | null {
  if (typeof result !== "object" || result === null) return null;
  const r = result as Record<string, unknown>;
  const key = typeof r.key === "string" && r.key ? r.key : fallbackKey;
  if (!key) return null;
  const appPath = typeof r.appPath === "string" && r.appPath.startsWith("/") && !r.appPath.startsWith("//") ? r.appPath : null;
  return { key, url: typeof r.url === "string" ? r.url : null, appPath };
}

/** The widget's own window shows no app page: an app link there brings the app forward on it. */
export const inWidget = () => window.location.pathname.startsWith("/widget");

/** One of the app's pages in the app's own window (from the widget): the native window, else the app's browser tab. */
export function openInApp(path: string) {
  if (isNative()) void showNativeWindow(path).catch(() => undefined);
  else window.open(path, "inkledger");
}
