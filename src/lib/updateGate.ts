import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { APP_BUILD_META } from "@contracts/appBuild";
import { bootstrapUrl, clientVerdict, isVersionInfo, type ClientShell, type VersionInfo } from "@contracts/version";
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
  /** The app updates itself (UPDATE_SINCE and later, desktop). */
  | { kind: "updater" }
  /** The installer of the release, downloaded by hand: an app too old for the updater, Android. */
  | { kind: "link"; url: string; android: boolean }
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

export function wayOf(native: Pick<NativeInfo, "platform" | "version">, info: VersionInfo): UpdateWay {
  if (!info.released) return { kind: "none" };
  if ((native.platform === "macos" || native.platform === "windows") && versionAtLeast(native.version, UPDATE_SINCE)) return { kind: "updater" };
  const url = bootstrapUrl(native.platform, info.version);
  return url ? { kind: "link", url, android: native.platform === "android" } : { kind: "none" };
}

export function gateOf(info: VersionInfo | null, native: Pick<NativeInfo, "platform" | "version"> | null | undefined, build: string | null): UpdateGate {
  if (!info) return { kind: "none" };
  const shell = shellOf(native);
  const verdict = shell ? clientVerdict(shell, info) : "ok";
  if (verdict === "blocked" && shell && native) return { kind: "blocked", info, client: shell.version, platform: shell.platform, way: wayOf(native, info) };
  if (info.build && build && info.build !== build) return { kind: "reload", info };
  // Behind a server with no release (a canary, a local build): nothing to update to, nothing said.
  if (verdict === "behind" && shell && native && info.released) return { kind: "behind", info, client: shell.version, platform: shell.platform, way: wayOf(native, info) };
  if (verdict === "newer" && shell) return { kind: "newer", info, client: shell.version };
  return { kind: "none" };
}

/** What a dismissed bar is remembered by: it comes back for the next version (or build). */
export function dismissKey(gate: UpdateGate): string | null {
  switch (gate.kind) {
    case "behind":
    case "newer":
      return `${gate.kind}:${gate.info.version}`;
    case "reload":
      return `reload:${gate.info.build ?? ""}`;
    default:
      return null;
  }
}

const dismissed = deviceSetting<string | null>("ikl-update-dismissed", raw => raw, v => v);

async function readVersion(): Promise<VersionInfo | null> {
  try {
    const res = await fetch("/api/version", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return isVersionInfo(body) ? body : null;
  } catch {
    return null;
  }
}

/** The page's gate: what the server and this shell say, and the bar's dismissal. */
export function useUpdateGate(): { gate: UpdateGate; dismissed: boolean; dismiss: () => void } {
  const version = useQuery({ queryKey: ["server-version"], queryFn: readVersion, staleTime: Infinity, retry: false, refetchOnWindowFocus: false });
  const native = useQuery({
    queryKey: ["native-shell"],
    queryFn: async () => (isNative() ? ((await nativeInfo().catch(() => undefined)) ?? null) : null),
    staleTime: Infinity,
    retry: false,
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
  const gate = gateOf(info, native.data, pageBuild);
  const key = dismissKey(gate);
  const seen = dismissed.use();
  const dismiss = useCallback(() => dismissed.set(key), [key]);
  return { gate, dismissed: key !== null && seen === key, dismiss };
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
      openExternal(way.url);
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
