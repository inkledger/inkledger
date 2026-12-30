import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { APP_BUILD_META } from "@contracts/appBuild";
import { bootstrapDownloads, clientVerdict, isVersionInfo, releaseReadyFor, type ClientShell, type Download, type VersionInfo } from "@contracts/version";
import { createStore } from "@/lib/store";
import { deviceSetting } from "@/lib/storage";
import { errorText } from "@/lib/errorText";
import {
  UPDATE_SINCE,
  isNative,
  nativeInfo,
  onUpdateProgress,
  openExternal,
  updateCheck,
  updateInstall,
  versionAtLeast,
  type NativeInfo,
  type UpdateBusy,
} from "@/lib/native";

/**
 * Whether this page and its app may go on with the server it shows (GET /api/version):
 *   - a native shell under the server's minimum is blocked until it updates (only when the server
 *     runs a published release: a canary or a local build has nothing to update to);
 *   - neither is said before the release has that shell's own file (each platform's comes when built);
 *   - a shell behind a released server, or ahead of any, is told, once per version;
 *   - a page of another build than the server serves (the web has no version of its own) is
 *     offered a reload, only once /api/version confirms it.
 * When /api/version can't be read (down, a 503, an old server, junk), nothing is gated.
 */

/** The build this page's code comes from; none in development. */
export const pageBuild = typeof document === "undefined" ? null : document.querySelector<HTMLMetaElement>(`meta[name="${APP_BUILD_META}"]`)?.content ?? null;

/** The server refused this page's build again after the one reload (providers/trpc.tsx): /api/version is asked again. */
export const buildRefused = createStore(0);

/** What the last hello of the live stream said (useLiveSync): a version or build unlike the one read asks again. */
export const serverHello = createStore<{ version: string | null; build: string | null } | null>(null);

/** How a shell gets the server's version. */
export type UpdateWay =
  /**
   * The app updates itself (UPDATE_SINCE and later, desktop). `fallback`: the installer's links, offered
   * when the app can't check (a sign-in proxy in front of the server answers the app, not the page).
   */
  | { kind: "updater"; fallback: Download[] }
  /**
   * The installer of the release, downloaded by hand: an app too old for the updater, Android. A Mac
   * that doesn't say its architecture gets one link per Mac build (contracts/version.ts bootstrapDownloads).
   */
  | { kind: "link"; downloads: Download[]; android: boolean }
  /** No way from here (Linux, iOS, a server without a release). */
  | { kind: "none" };

export type UpdateGate =
  | { kind: "none" }
  | { kind: "reload"; info: VersionInfo }
  | { kind: "blocked" | "behind"; info: VersionInfo; client: string; platform: ClientShell["platform"]; way: UpdateWay }
  | { kind: "newer"; info: VersionInfo; client: string };

/** The native shell as the version contract names it; null in the browser and on iOS. */
export function shellOf(native: Pick<NativeInfo, "platform" | "version"> | null | undefined): ClientShell | null {
  if (!native) return null;
  if (native.platform === "android") return { platform: "android", version: native.version };
  return native.platform === "ios" ? null : { platform: "desktop", version: native.version };
}

export function wayOf(native: Pick<NativeInfo, "platform" | "version" | "arch">, info: VersionInfo): UpdateWay {
  if (!info.released) return { kind: "none" };
  const downloads = bootstrapDownloads(native.platform, info.version, native.arch);
  if ((native.platform === "macos" || native.platform === "windows") && versionAtLeast(native.version, UPDATE_SINCE)) return { kind: "updater", fallback: downloads };
  return downloads.length > 0 ? { kind: "link", downloads, android: native.platform === "android" } : { kind: "none" };
}

/** The server's release is out, without this shell's file yet: nothing to offer, asked again later. */
const awaitsFile = (native: Pick<NativeInfo, "platform" | "arch">, info: VersionInfo): boolean => info.released && !releaseReadyFor(native.platform, info, native.arch);

/**
 * Every bar or block that applies, the one that matters most first: a block alone (nothing else is
 * drawn), else the update offered, then a page build to reload, then a server behind its app.
 */
export function gatesOf(info: VersionInfo | null, native: Pick<NativeInfo, "platform" | "version" | "arch"> | null | undefined, build: string | null): UpdateGate[] {
  if (!info) return [];
  const shell = shellOf(native);
  const verdict = shell ? clientVerdict(shell, info) : "ok";
  const gates: UpdateGate[] = [];
  if (shell && native && !awaitsFile(native, info) && (verdict === "blocked" || verdict === "behind")) {
    const way = wayOf(native, info);
    // Blocked only with a way out: a platform with no release file (Linux) is told, never locked.
    if (verdict === "blocked" && way.kind !== "none") return [{ kind: "blocked", info, client: shell.version, platform: shell.platform, way }];
    // Behind a server with no release (a canary, a local build): nothing to update to, nothing said.
    if (info.released) gates.push({ kind: "behind", info, client: shell.version, platform: shell.platform, way });
  }
  if (info.build && build && info.build !== build) gates.push({ kind: "reload", info });
  if (verdict === "newer" && shell) gates.push({ kind: "newer", info, client: shell.version });
  return gates;
}

export function gateOf(info: VersionInfo | null, native: Pick<NativeInfo, "platform" | "version" | "arch"> | null | undefined, build: string | null): UpdateGate {
  return gatesOf(info, native, build)[0] ?? { kind: "none" };
}

type BarKind = "behind" | "newer" | "reload";

/** What a dismissed bar is remembered by, per kind of bar: it comes back for the next version (or build). */
export function dismissKey(gate: UpdateGate): { bar: BarKind; key: string } | null {
  switch (gate.kind) {
    case "behind":
    case "newer":
      return { bar: gate.kind, key: gate.info.version };
    case "reload":
      return { bar: "reload", key: gate.info.build ?? "" };
    default:
      return null;
  }
}

const dismissals: Record<BarKind, ReturnType<typeof deviceSetting<string | null>>> = {
  behind: deviceSetting<string | null>("ikl-update-dismissed-behind", raw => raw, v => v),
  newer: deviceSetting<string | null>("ikl-update-dismissed-newer", raw => raw, v => v),
  reload: deviceSetting<string | null>("ikl-update-dismissed-reload", raw => raw, v => v),
};

/** The first gate not dismissed (a block never is). */
export function shownGate(gates: UpdateGate[], seen: Record<BarKind, string | null>): UpdateGate {
  return gates.find(gate => {
    const d = dismissKey(gate);
    return d === null || seen[d.bar] !== d.key;
  }) ?? { kind: "none" };
}


async function readVersion(): Promise<VersionInfo | null> {
  // The static demo has no server: nothing to read, nothing gated.
  if (import.meta.env.VITE_DEMO) return null;
  try {
    const res = await fetch("/api/version", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return isVersionInfo(body) ? body : null;
  } catch {
    return null;
  }
}

/** While blocked, /api/version is asked again this often (and on focus): a server rolled back or a new minimum frees the app. */
export const BLOCKED_RECHECK_MS = 60_000;

/** How often /api/version is asked again while the release lacks this shell's file. */
export const AWAITED_RECHECK_MS = 30 * 60_000;

/** The page's gate: what the server and this shell say, the bar shown (dismissals per kind), and a recheck. */
export function useUpdateGate(): { gate: UpdateGate; dismiss: () => void; recheck: () => void } {
  const native = useQuery({
    queryKey: ["native-shell"],
    queryFn: async () => (isNative() ? ((await nativeInfo().catch(() => undefined)) ?? null) : null),
    staleTime: Infinity,
    retry: false,
  });
  const shell = native.data;
  const version = useQuery({
    queryKey: ["server-version"],
    queryFn: readVersion,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: q => (shell && q.state.data && awaitsFile(shell, q.state.data) ? AWAITED_RECHECK_MS : false),
  });
  const refused = buildRefused.use();
  const hello = serverHello.use();
  const { refetch } = version;
  const info = version.data ?? null;
  // Asked again when the server refused this page's build, or its live stream names another version or build.
  useEffect(() => {
    if (refused > 0) void refetch();
  }, [refused, refetch]);
  useEffect(() => {
    // An older server's hello names no version: only its build is compared.
    if (hello && info && ((hello.version !== null && hello.version !== info.version) || hello.build !== info.build)) void refetch();
  }, [hello, info, refetch]);
  const seen = { behind: dismissals.behind.use(), newer: dismissals.newer.use(), reload: dismissals.reload.use() };
  const gate = shownGate(gatesOf(info, native.data, pageBuild), seen);
  const d = dismissKey(gate);
  const bar = d?.bar;
  const key = d?.key;
  const dismiss = useCallback(() => {
    if (bar && key !== undefined) dismissals[bar].set(key);
  }, [bar, key]);
  const recheck = useCallback(() => void refetch(), [refetch]);
  return { gate, dismiss, recheck };
}

/** While mounted (the block on screen): /api/version again every BLOCKED_RECHECK_MS and when the window comes back. */
export function useRecheckWhileBlocked(recheck: () => void): void {
  useEffect(() => {
    const timer = setInterval(recheck, BLOCKED_RECHECK_MS);
    window.addEventListener("focus", recheck);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", recheck);
    };
  }, [recheck]);
}

export type UpdateRun =
  | { phase: "idle" }
  | { phase: "checking" }
  /** The release isn't there yet (CI still publishing it). */
  | { phase: "notReady" }
  /** The restart would cut these: asked first. */
  | { phase: "confirm"; busy: UpdateBusy[] }
  | { phase: "downloading"; downloaded: number; total: number | null }
  | { phase: "failed"; message: string };

/** Running the update of this app: the updater, or the installer's link opened in the system browser. */
export function useUpdateRun(way: UpdateWay): { run: UpdateRun; start: () => void; confirm: () => void; cancel: () => void } {
  const [run, setRun] = useState<UpdateRun>({ phase: "idle" });
  const downloading = run.phase === "downloading";
  useEffect(() => {
    if (!downloading) return;
    return onUpdateProgress(p => setRun({ phase: "downloading", downloaded: p.downloaded, total: p.total }));
  }, [downloading]);
  const install = useCallback(async (confirmed: boolean) => {
    setRun({ phase: "downloading", downloaded: 0, total: null });
    try {
      // On success the app restarts: this only returns what would be cut, when something would.
      const busy = (await updateInstall(confirmed)) ?? [];
      setRun(busy.length > 0 ? { phase: "confirm", busy } : { phase: "idle" });
    } catch (e) {
      setRun({ phase: "failed", message: errorText(e) });
    }
  }, []);
  const start = useCallback(() => {
    if (way.kind === "link") {
      // Several installers (a Mac that doesn't say which it is): each has its own button instead.
      if (way.downloads.length === 1) openExternal(way.downloads[0].url);
      return;
    }
    if (way.kind !== "updater") return;
    setRun({ phase: "checking" });
    void (async () => {
      try {
        const found = await updateCheck();
        if (!found) setRun({ phase: "notReady" });
        else await install(false);
      } catch (e) {
        setRun({ phase: "failed", message: errorText(e) });
      }
    })();
  }, [way, install]);
  const confirm = useCallback(() => void install(true), [install]);
  const cancel = useCallback(() => setRun({ phase: "idle" }), []);
  return { run, start, confirm, cancel };
}
