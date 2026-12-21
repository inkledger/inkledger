import type { LocalJob, LocalOutcome } from "@contracts/aiLocal";
import type { FindResult, GitLogResult, GitShowResult, GrepResult, LsResult, ReadResult } from "@contracts/codeTools";
import { t } from "@/i18n";

/**
 * Bridge to the native shell (Tauri, src-tauri/). The same web app runs in the
 * browser and inside the app's window; there `window.__TAURI__` exists and the
 * system features (tray, notifications, shortcuts, idle) go through it. In the
 * browser every function here is a no-op, so no Tauri package is bundled.
 */

type TauriGlobal = {
  core: { invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
  event?: {
    listen: <T>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void>;
  };
};

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}

/** Running inside the native app's window. */
export function isNative(): boolean {
  return typeof window !== "undefined" && window.__TAURI__ !== undefined;
}

/** Calls a native command; `undefined` in the browser. */
export async function invokeNative<T>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  const tauri = window.__TAURI__;
  return tauri ? tauri.core.invoke<T>(cmd, args) : undefined;
}

/**
 * Subscribes to an event the app sends (`native-command`, `system-away`);
 * returns the unsubscribe. A no-op in the browser.
 */
export function onNativeEvent<T>(event: string, cb: (payload: T) => void): () => void {
  const listen = window.__TAURI__?.event?.listen;
  if (!listen) return () => {};
  let stop: (() => void) | undefined;
  let cancelled = false;
  void listen<T>(event, e => cb(e.payload)).then(unlisten => {
    if (cancelled) unlisten();
    else stop = unlisten;
  });
  return () => {
    cancelled = true;
    stop?.();
  };
}

/** Commands from the menu bar and the global shortcuts. */
export type NativeCommandName = "toggle" | "stop" | "quick-start" | "pause";
/**
 * What `native-command` carries: a bare name (the shortcuts, the focus timer's items: the page picks
 * the timer), or one aimed at a timer of the menu bar's list (`tray-timer-<gen>-<n>-pause|stop`, apps that
 * have set_tray_timers).
 */
export type NativeCommand = NativeCommandName | { cmd: NativeCommandName; issueKey?: string; connectionId?: number };

/** Either form as one shape. */
export function nativeCommandOf(payload: NativeCommand): { cmd: NativeCommandName; issueKey?: string; connectionId?: number } {
  return typeof payload === "string" ? { cmd: payload } : payload;
}

export type TrayTimer = {
  issueKey: string;
  summary: string | null;
  elapsedSeconds: number;
  running: boolean;
};

/** The timer the menu bar shows (null: none). */
export async function setTrayTimer(timer: TrayTimer | null): Promise<void> {
  await invokeNative("set_tray_state", { timer });
}

/** One line of the menu bar's list: `label` says who runs it ("Claude Code · project") or what it is. */
export type TrayLine = {
  issueKey: string;
  connectionId: number;
  label: string | null;
  elapsedSeconds: number;
  running: boolean;
};

/** The first app version with set_tray_timers (the menu bar lists every timer); older apps get set_tray_state. */
export const TRAY_TIMERS_SINCE = "0.3.0";

/** `version` (the app's, "x.y.z") is at least `since`. */
export function versionAtLeast(version: string, since: string): boolean {
  const parts = (v: string) => v.split(/[.+-]/).slice(0, 3).map(n => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(version), parts(since)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/** Every timer for the menu bar, the one its title shows (and ⌥⇧P acts on) first. */
export async function setTrayTimers(timers: TrayLine[]): Promise<void> {
  await invokeNative("set_tray_timers", { timers });
}

/**
 * The floating widget (a window of its own, label "widget", on the route /widget): always in front,
 * it shows every timer and one alert at a time (src/pages/Widget.tsx). The first app version with it;
 * older apps have none of these commands.
 */
export const WIDGET_SINCE = "0.3.0";

/** The first app version that minimises the widget to a pill (widget_minimize); older apps keep it full. */
export const WIDGET_PILL_SINCE = "0.3.1";

/**
 * Whether the user turned the widget on (kept by the app), whether its window is on screen now and
 * whether the user minimised it to a pill (kept by the app; absent before WIDGET_PILL_SINCE).
 */
export type WidgetStatus = { enabled: boolean; open: boolean; minimized?: boolean };

/** Turns the widget on (its window is made, hidden until it has something to show) or off (closed). */
export async function setWidgetEnabled(enabled: boolean): Promise<void> {
  await invokeNative("set_widget_enabled", { enabled });
}

export async function widgetStatus(): Promise<WidgetStatus | undefined> {
  return invokeNative<WidgetStatus>("widget_status");
}

/** A new alert in front: the widget shows itself above the other apps, without taking the keyboard. */
export async function widgetAttention(): Promise<void> {
  await invokeNative("widget_attention");
}

/** The widget's window on screen (timers run) or off it (nothing to show): asked by the widget's own page. */
export async function widgetShow(): Promise<void> {
  await invokeNative("widget_show");
}

export async function widgetHide(): Promise<void> {
  await invokeNative("widget_hide");
}

/** The widget as a small pill (always on top, the same window) or back to its full frame; kept across restarts. */
export async function widgetMinimize(minimized: boolean): Promise<void> {
  await invokeNative("widget_minimize", { minimized });
}

/**
 * The page's own window follows the pointer until its button goes up (the system's window drag, Tauri's
 * start_dragging, granted to the widget's window since WIDGET_SINCE): what `data-tauri-drag-region` does
 * on a press, for a control that drags only once the press moves (`pressOrDrag`).
 */
export async function startWindowDrag(): Promise<void> {
  await invokeNative("plugin:window|start_dragging");
}

/** A system notification through the app (Notification Center). */
export async function notifyNative(title: string, body?: string): Promise<void> {
  await invokeNative("notify", { title, body });
}

/**
 * Brings the app's main window forward, on one of its pages when `path` names one (the widget's "Open
 * issue": the main page goes there on `open-path`). An app from before it ignores the path and only
 * shows the window.
 */
export async function showNativeWindow(path?: string): Promise<void> {
  await invokeNative("show_window", path ? { path } : undefined);
}

export type NativeInfo = {
  version: string;
  platform: "macos" | "windows" | "linux" | "ios" | "android";
  /** The architecture the app runs as ("aarch64", "x86_64"); missing from apps up to 0.3.4. */
  arch?: string;
  desktop: boolean;
  autostart: boolean | null;
  shortcuts: { keys: string; label: string; ok: boolean }[];
};

export async function nativeInfo(): Promise<NativeInfo | undefined> {
  return invokeNative<NativeInfo>("native_info");
}

export async function setAutostart(enabled: boolean): Promise<void> {
  await invokeNative("set_autostart", { enabled });
}

/**
 * Sign-out from the app (after the session is ended): this server's profile
 * is removed, the others stay; back to the profiles page.
 */
export async function forgetServer(): Promise<void> {
  await invokeNative("forget_server");
}

/** A server the app knows: its own Jira and user. `url` is also the id. */
export type ServerProfile = { url: string; name: string; user: string | null; jira: string | null };
export type ServerProfiles = { list: ServerProfile[]; active: string | null };

export async function listProfiles(): Promise<ServerProfiles | undefined> {
  return invokeNative<ServerProfiles>("list_profiles");
}

/** Switch the window to another profile (checked first: rejects if down). */
export async function openProfile(url: string): Promise<void> {
  await invokeNative("open_profile", { url });
}

/** Checks a server, saves it as a profile and opens it (rejects if down). */
export async function addProfile(url: string, name: string | null): Promise<void> {
  await invokeNative("add_profile", { url, name });
}

export async function renameProfile(url: string, name: string): Promise<void> {
  await invokeNative("rename_profile", { url, name });
}

export async function removeProfile(url: string): Promise<void> {
  await invokeNative("remove_profile", { url });
}

/** Sharing this Mac's server on the Wi-Fi (desktop app, src-tauri/src/lan.rs). */
export type LanStatus = {
  running: boolean;
  target: string | null;
  /** https://<name or ip>:47843 */
  addresses: string[];
  /** http://<ip>:47844: certificate and steps for a phone's first visit */
  welcome: string | null;
  fingerprint: string | null;
  error: string | null;
};

export async function lanStatus(): Promise<LanStatus | undefined> {
  return invokeNative<LanStatus>("lan_status");
}

/** Shares the server this window shows (must be on this Mac); `names`: the user's DNS names for it. */
export async function lanStart(names: string[] = []): Promise<LanStatus | undefined> {
  return invokeNative<LanStatus>("lan_start", { names });
}

/** Tailscale on this Mac, as the desktop app sees it. */
export type TailscaleInfo = {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  https: boolean;
  /** What `serve` publishes: https://<name>:<port>/ → target ("http://127.0.0.1:47823") */
  serves: { port: number; target: string }[];
};

export async function tailscaleInfo(): Promise<TailscaleInfo | undefined> {
  return invokeNative<TailscaleInfo>("tailscale_info");
}

/** Publishes this Mac's server (port) on its Tailscale name, same port. Rejects with what to do. */
export async function tailscaleServe(port: number): Promise<TailscaleInfo | undefined> {
  return invokeNative<TailscaleInfo>("tailscale_serve", { port });
}

export async function lanStop(): Promise<LanStatus | undefined> {
  return invokeNative<LanStatus>("lan_stop");
}

/** The app's start page (first server, or when none answers). */
export async function manageProfiles(): Promise<void> {
  await invokeNative("manage_profiles");
}

/** Tells the app who is signed in here, shown next to the profile. */
export async function setProfileInfo(user: string, jira: string): Promise<void> {
  await invokeNative("set_profile_info", { user, jira });
}

/**
 * Notification permission as the system reports it: "granted", "denied",
 * "prompt" (not asked yet) or "unknown" (macOS doesn't tell apps).
 */
export type NativePermission = "granted" | "denied" | "prompt" | "unknown";

export async function notificationPermission(): Promise<NativePermission | undefined> {
  return invokeNative<NativePermission>("notification_permission");
}

export async function requestNotificationPermission(): Promise<NativePermission | undefined> {
  return invokeNative<NativePermission>("request_notification_permission");
}

/** System settings panes the permissions guide opens. */
export type SettingsPane = "notifications" | "login-items" | "keyboard" | "focus";

export async function openSystemSettings(pane: SettingsPane): Promise<void> {
  await invokeNative("open_system_settings", { pane });
}

/**
 * The Desk chat's code tools (src-tauri/src/code.rs, docs/work/desk.md batch 4d): read-only,
 * on a repository root this server's page was allowed to read (a native dialog, once).
 */
export type CodeRootStatus = { root: string; allowed: boolean; git: boolean };

/** Which roots this server may read (nothing is looked at for the others). */
export async function codeRoots(roots: string[]): Promise<CodeRootStatus[] | undefined> {
  return invokeNative<CodeRootStatus[]>("code_roots", { roots });
}

/** Asks the user in a native dialog to let the chat read this root; true when allowed. */
export async function codeAllowRoot(root: string): Promise<boolean | undefined> {
  return invokeNative<boolean>("code_allow_root", { root });
}

export async function codeLs(root: string, path: string): Promise<LsResult | undefined> {
  return invokeNative<LsResult>("code_ls", { root, path });
}

export async function codeFind(root: string, pattern: string, path: string): Promise<FindResult | undefined> {
  return invokeNative<FindResult>("code_find", { root, pattern, path });
}

export async function codeGrep(root: string, query: string, regex: boolean, glob: string | null): Promise<GrepResult | undefined> {
  return invokeNative<GrepResult>("code_grep", { root, query, regex, glob });
}

export async function codeRead(root: string, path: string, from: number | null, to: number | null): Promise<ReadResult | undefined> {
  return invokeNative<ReadResult>("code_read", { root, path, from, to });
}

export async function codeGitLog(root: string, grep: string | null, path: string | null, limit: number): Promise<GitLogResult | undefined> {
  return invokeNative<GitLogResult>("code_git_log", { root, grep, path, limit });
}

export async function codeGitShow(root: string, commit: string, path: string | null): Promise<GitShowResult | undefined> {
  return invokeNative<GitShowResult>("code_git_show", { root, commit, path });
}

/**
 * Issue planning with the user's own Claude Code (src-tauri/src/ai_local.rs, docs/work/ai-layer.md §5):
 * the program found here, this server's consent, the runs, the outcomes waiting to be posted.
 */
export type AiLocalProgram = { path: string; version: string | null; missing: string[] };
export type AiLocalConsent = { program: string; auto: boolean; at: number };
export type AiLocalStatus = { program: AiLocalProgram | null; consent: AiLocalConsent | null; running: number | null; busy: boolean };
export type AiLocalRepo = { label: string; remote: string | null; branch: string | null; head: string | null; dirty: boolean | null };
export type AiLocalRoot = { root: string; allowed: boolean; repo: AiLocalRepo | null };
/** One tool call the app saw a run make (`root`: its folder's label, "" for the run's own folder). */
export type AiLocalCall = { tool: string; root: string; path: string; ok: boolean; via: string };
/** What the app tells the page while a run goes on (its calls so far, the newest one; older builds: none) and when it ends (only this server's). */
export type AiLocalEvent = { origin: string; runId: number; calls: number; last?: AiLocalCall | null };

/**
 * Whether this app can hand this server's issues to a coding agent (macOS, Windows), whether it
 * does, with writing issue work allowed, and with writing on the tracker allowed.
 */
export type AgentLink = { supported: boolean; linked: boolean; write?: boolean; issues?: boolean };

/**
 * What an agent key may do: read always, and also write plans and resolutions, write on the tracker
 * and/or run the user's timers (track time) (api/agent/keys.ts).
 */
export type AgentScope = "read" | "work:write" | "issues:write" | "timer:write";
export type AgentScopes = AgentScope[];
/** What the user said yes to in the app's dialogs: the key's label and scopes. */
export type AgentLinkChoice = { label: string; scopes: AgentScopes };

export async function agentLinkStatus(): Promise<AgentLink | undefined> {
  return invokeNative<AgentLink>("agent_link_status");
}

/**
 * Asks the user in native dialogs to let coding agents on this computer read this server's issues,
 * then whether they may also write plans and resolutions, then comment and change status on the
 * tracker: the label the key is made with (this
 * computer's name) and its scopes when they say yes to reading, null if not.
 */
export async function agentLinkConfirm(): Promise<AgentLinkChoice | null | undefined> {
  const said = await invokeNative<string | { label: string; scopes: string[] } | null>("agent_link_confirm");
  // An app from before scopes answers the label alone: read only.
  if (typeof said === "string") return { label: said, scopes: ["read"] };
  if (!said) return said;
  // Read first, then the known scopes said yes to, in the server's order.
  const known: AgentScope[] = ["work:write", "issues:write", "timer:write"];
  return { label: said.label, scopes: ["read", ...known.filter((s) => said.scopes.includes(s))] };
}

/** Keeps the key just made for this server in the system's credential store (only right after agentLinkConfirm). */
export async function agentLinkStore(key: string): Promise<void> {
  await invokeNative("agent_link_store", { key });
}

/** Unlinks this server: its key revokes itself on the server and leaves the Keychain. */
export async function agentUnlink(): Promise<void> {
  await invokeNative("agent_unlink");
}

export async function aiLocalDetect(): Promise<AiLocalStatus | undefined> {
  return invokeNative<AiLocalStatus>("ai_local_detect");
}

/** Asks the user in a native dialog; null when they said no. */
export async function aiLocalConsent(auto: boolean): Promise<AiLocalConsent | null | undefined> {
  return invokeNative<AiLocalConsent | null>("ai_local_consent", { auto });
}

export async function aiLocalRevoke(): Promise<void> {
  await invokeNative("ai_local_revoke");
}

export async function aiLocalInspect(roots: string[]): Promise<AiLocalRoot[] | undefined> {
  return invokeNative<AiLocalRoot[]>("ai_local_inspect", { roots });
}

export async function aiLocalRun(job: LocalJob): Promise<number | undefined> {
  return invokeNative<number>("ai_local_run", { job });
}

export async function aiLocalCancel(runId: number): Promise<boolean | undefined> {
  return invokeNative<boolean>("ai_local_cancel", { runId });
}

/** This server's finished runs not yet posted; `posted` drops the ones the server has. */
export async function aiLocalTake(posted: number[]): Promise<LocalOutcome[] | undefined> {
  return invokeNative<LocalOutcome[]>("ai_local_take", { posted });
}

/** A link that leaves the app: another origin over http(s), or mailto. */
export function isExternalHref(href: string, origin: string): boolean {
  try {
    const url = new URL(href, origin);
    if (url.protocol === "mailto:") return true;
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== origin;
  } catch {
    return false;
  }
}

/** Opens a link outside the app: the system browser in the native app, a new tab otherwise. */
export function openExternal(url: string): void {
  if (isNative()) void invokeNative("plugin:opener|open_url", { url });
  else window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Native window setup: a `native` class on <html> for styling, and links to
 * other sites (Jira, attachments elsewhere) open in the system browser — the
 * app window never navigates away from the server.
 */
export function installNativeShell(): void {
  if (!isNative()) return;
  document.documentElement.classList.add("native");
  document.addEventListener(
    "click",
    e => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(a instanceof HTMLAnchorElement)) return;
      if (!isExternalHref(a.href, window.location.origin)) return;
      e.preventDefault();
      void invokeNative("plugin:opener|open_url", { url: a.href });
    },
    true
  );
}

/** Shortcuts taken by another app: "Active", "1 taken", "2 taken". */
export function busyLabel(n: number): string {
  return n === 0 ? t("settings.permissions.shortcutsActive") : t("settings.permissions.shortcutsBusy", { count: n });
}

// ---- Updates of the app (src-tauri/src/update.rs) ----

/**
 * The first app version that updates itself: the release of its server's version, signed, newer
 * than its own. Older apps have no update command: the page links their installer instead.
 */
export const UPDATE_SINCE = "0.3.1";

/** The release update_check found: the app reads the server's version itself, never the page's word. */
export type NativeUpdate = { version: string; currentVersion: string; notes: string | null };

/** What `update-progress` carries while the update downloads (bytes). */
export type NativeUpdateProgress = { downloaded: number; total: number | null };

/** Something the restart would cut: a local AI run, the Wi-Fi sharing. */
export type UpdateBusy = "ai-local" | "lan";

/** The release of the server's version, when it is newer than this app; null when there is none. */
export async function updateCheck(): Promise<NativeUpdate | null | undefined> {
  return invokeNative<NativeUpdate | null>("update_check");
}

/**
 * Installs what updateCheck found and restarts the app (the promise then never settles). Without
 * `confirmed`, it answers what the restart would cut instead, when something would.
 */
export async function updateInstall(confirmed: boolean): Promise<UpdateBusy[] | undefined> {
  return invokeNative<UpdateBusy[]>("update_install", { confirmed });
}

export function onUpdateProgress(cb: (p: NativeUpdateProgress) => void): () => void {
  return onNativeEvent<NativeUpdateProgress>("update-progress", cb);
}
