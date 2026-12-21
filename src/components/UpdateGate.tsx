import type { ReactNode } from "react";
import { Download, RefreshCw, TriangleAlert, X } from "lucide-react";
import { BrandMark } from "@/components/app/BrandMark";
import { Chip } from "@/components/app/Chip";
import { Meter } from "@/components/app/Meter";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { manageProfiles, openExternal } from "@/lib/native";
import { useRecheckWhileBlocked, useUpdateGate, useUpdateRun, type UpdateGate as Gate, type UpdateWay } from "@/lib/updateGate";
import type { Download as Installer, VersionInfo } from "@contracts/version";
import { t } from "@/i18n";

type ShellGate = Extract<Gate, { kind: "blocked" | "behind" }>;

/** Reloads the page from the server, the service worker updated first (as a refused build does). */
async function reloadPage(): Promise<void> {
  try {
    await (await navigator.serviceWorker?.getRegistration())?.update();
  } catch {
    // no service worker: a plain reload
  }
  location.reload();
}

/** Installers for two Macs (an app that doesn't say which it runs on): the person picks theirs. */
const forEachMac = (installers: Installer[]): boolean => installers.length > 1;

/** How this shell gets the version: the sentence said beside the button. */
function wayText(gate: ShellGate): string | null {
  const server = gate.info.version;
  if (gate.way.kind === "link") {
    if (gate.way.android) return t("ui.update.android", { server });
    return [t("ui.update.bootstrap", { server }), forEachMac(gate.way.downloads) ? t("ui.update.whichMac") : null].filter(Boolean).join(" ");
  }
  if (gate.way.kind === "none") return gate.info.released ? t("ui.update.noWay", { server }) : null;
  return null;
}

/** One button per installer, named for its Mac when there are two; `plain` names a lone one. */
function InstallerButtons({ installers, plain, hint, size, variant }: { installers: Installer[]; plain: string; hint?: boolean; size: "sm" | "default"; variant?: "outline" }) {
  const several = forEachMac(installers);
  return (
    <>
      <div className="flex flex-wrap justify-center gap-2">
        {installers.map(d => (
          <Button key={d.url} variant={variant} size={size} onClick={() => openExternal(d.url)}>
            <Download aria-hidden />
            {!several || d.mac === null ? plain : d.mac === "aarch64" ? t("ui.update.downloadAppleSilicon") : t("ui.update.downloadIntel")}
          </Button>
        ))}
      </div>
      {hint && several && <p className="text-body-sm text-muted-foreground">{t("ui.update.whichMac")}</p>}
    </>
  );
}

/** The update itself: the updater with its progress, or the installer's link; failures say why and retry. */
function UpdateAction({ way, info, compact }: { way: UpdateWay; info: VersionInfo; compact?: boolean }) {
  const { run, start, confirm, cancel } = useUpdateRun(way);
  const size = compact ? "sm" : "default";
  if (way.kind === "none") {
    return info.releaseUrl ? (
      <Button variant="outline" size={size} onClick={() => openExternal(info.releaseUrl ?? "")}>
        {t("ui.update.releasePage")}
      </Button>
    ) : null;
  }
  switch (run.phase) {
    case "checking":
      return (
        <span role="status" className="flex items-center gap-2 text-body-sm text-muted-foreground">
          <Spinner decorative className="h-4 w-4" />
          {t("ui.update.checking")}
        </span>
      );
    case "downloading":
      return (
        <div role="status" className="flex w-full max-w-xs flex-col gap-1.5">
          <span className="flex items-center gap-2 text-body-sm text-muted-foreground">
            {/* Size unknown (the server didn't say): a spinner, never a progress bar stuck at 0 %. */}
            {run.total === null && <Spinner decorative className="h-4 w-4" />}
            {t("ui.update.downloading")}
          </span>
          {run.total !== null && <Meter value={run.downloaded} max={run.total} size="sm" label={t("ui.update.progress")} />}
        </div>
      );
    case "confirm":
      return (
        <div role="alertdialog" aria-label={t("ui.update.confirmTitle")} className="flex flex-col gap-2">
          <p className="font-medium">{t("ui.update.confirmTitle")}</p>
          {run.busy.includes("ai-local") && <p className="text-body-sm text-muted-foreground">{t("ui.update.confirmAiLocal")}</p>}
          {run.busy.includes("lan") && <p className="text-body-sm text-muted-foreground">{t("ui.update.confirmLan")}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size={size} onClick={confirm}>
              {t("ui.update.confirmAction")}
            </Button>
            <Button variant="ghost" size={size} onClick={cancel}>
              {t("ui.update.cancel")}
            </Button>
          </div>
        </div>
      );
    case "notReady":
      return (
        <div role="status" className="flex flex-col gap-2">
          <p className="text-body-sm text-muted-foreground">{t("ui.update.notReady", { server: info.version })}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size={size} onClick={start}>
              {t("common.retry")}
            </Button>
            {info.releaseUrl && (
              <Button variant="ghost" size={size} onClick={() => openExternal(info.releaseUrl ?? "")}>
                {t("ui.update.releasePage")}
              </Button>
            )}
          </div>
        </div>
      );
    case "failed":
      return (
        <div className="flex flex-col items-center gap-2">
          <ErrorState className="py-2" title={t("ui.update.failed", { error: run.message })} onRetry={start} />
          {/* The app couldn't check (a sign-in proxy answers it, not the page): the installer by hand. */}
          {way.kind === "updater" && way.fallback.length > 0 && <InstallerButtons installers={way.fallback} plain={t("ui.update.downloadInstaller")} hint size={size} variant="outline" />}
        </div>
      );
    default:
      // A Mac that doesn't say which it is: a button per Mac build (the sentence beside says how to tell).
      if (way.kind === "link" && forEachMac(way.downloads)) return <InstallerButtons installers={way.downloads} plain={t("ui.update.download")} size={size} />;
      return (
        <Button size={size} onClick={start}>
          {way.kind === "link" ? <Download aria-hidden /> : <RefreshCw aria-hidden />}
          {way.kind === "link" ? t("ui.update.download") : t("ui.update.update")}
        </Button>
      );
  }
}

/** The whole window while this app is under the server's minimum: only the update is offered. */
function UpdateRequired({ gate, recheck }: { gate: ShellGate; recheck: () => void }) {
  const how = wayText(gate);
  // Unmounted with the block: a new minimum or a rolled-back server frees the app without a restart.
  useRecheckWhileBlocked(recheck);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-5 bg-canvas px-5 py-10 text-center">
      <BrandMark className="h-12 w-12" />
      <div role="alert" className="flex max-w-md flex-col items-center gap-2">
        <h1 className="text-heading">{t("ui.update.requiredTitle")}</h1>
        <p className="text-body-sm text-muted-foreground">
          {t("ui.update.requiredBody", { server: gate.info.version, min: gate.info.minClient[gate.platform], client: gate.client })}
        </p>
        {how && <p className="text-body-sm text-muted-foreground">{how}</p>}
      </div>
      <UpdateAction way={gate.way} info={gate.info} />
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="ghost" size="sm" onClick={recheck}>
          {t("ui.update.checkAgain")}
        </Button>
        {/* The block is this server's: the app's other profiles stay a click away. */}
        <Button variant="ghost" size="sm" onClick={() => void manageProfiles()}>
          {t("ui.update.changeServer")}
        </Button>
      </div>
    </main>
  );
}

/**
 * Around the signed-in app: a native shell under the server's minimum sees only the update;
 * anything else goes on (the bars are UpdateBanner's).
 */
export function UpdateGate({ children }: { children: ReactNode }) {
  const { gate, recheck } = useUpdateGate();
  return gate.kind === "blocked" ? <UpdateRequired gate={gate} recheck={recheck} /> : children;
}

/** Slim bar under the header: an update of this app, a server behind it, a new page build. Dismissed per version. */
export function UpdateBanner() {
  const { gate, dismiss } = useUpdateGate();
  if (gate.kind === "none" || gate.kind === "blocked") return null;
  const tone = gate.kind === "newer" ? "bg-warning-soft" : "bg-info-soft";
  const text =
    gate.kind === "reload"
      ? t("ui.update.newBuild")
      : gate.kind === "newer"
        ? t("ui.update.newer", { client: gate.client, server: gate.info.version })
        : [t("ui.update.behind", { server: gate.info.version, client: gate.client }), wayText(gate)].filter(Boolean).join(" ");
  return (
    <div className={`border-b ${tone}`} role="status" data-update-banner={gate.kind}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 py-2 text-body-sm md:px-6">
        {gate.kind === "newer" ? <TriangleAlert className="h-4 w-4 shrink-0 text-warning" aria-hidden /> : <Download className="h-4 w-4 shrink-0 text-info" aria-hidden />}
        <span className="min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">{text}</span>
        {gate.kind === "reload" && (
          <Button size="sm" variant="ghost" className="h-7 px-2.5" onClick={() => void reloadPage()}>
            {t("ui.update.reload")}
          </Button>
        )}
        {gate.kind === "behind" && <UpdateAction way={gate.way} info={gate.info} compact />}
        <Button size="icon-sm" variant="ghost" aria-label={t("ui.update.dismiss")} onClick={dismiss}>
          <X aria-hidden />
        </Button>
      </div>
    </div>
  );
}

/** The floating widget's header: a warning chip only (the app's window carries the update). */
export function UpdateChip() {
  const { gate } = useUpdateGate();
  if (gate.kind !== "blocked" && gate.kind !== "behind") return null;
  return <Chip tone="warning">{gate.kind === "blocked" ? t("ui.update.chipRequired") : t("ui.update.chipAvailable")}</Chip>;
}
