import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { Chip } from "@/components/app/Chip";
import { Button } from "@/components/ui/button";
import { useAiAllowed } from "@/hooks/useAi";
import { useNativeInfo } from "@/hooks/useNativeInfo";
import { aiLocalConsent, aiLocalDetect, aiLocalInspect, aiLocalRevoke, codeAllowRoot, isNative, type AiLocalRoot, type AiLocalStatus } from "@/lib/native";
import { toastError } from "@/lib/errorText";
import { t } from "@/i18n";

/**
 * Issue planning on this computer (docs/work/ai-layer.md §5): the user's Claude Code as the desktop
 * app finds it, what this server may run with it, and which of the folders below it may read. In the
 * browser, one line saying where it runs. Nothing for someone who may not plan issues.
 */
export function LocalPlanning({ paths }: { paths: string[] }) {
  const allowed = useAiAllowed("planning");
  const [info] = useNativeInfo();
  if (!allowed) return null;
  // In the app, nothing until it says what it runs on (a phone has no Claude Code).
  if (isNative() && !info) return null;
  if (!info?.desktop) {
    return (
      <SettingsGroup id="local-planning" title={t("settings.repositories.local.title")} keywords={t("settings.categories.repositories.keywords")}>
        <p className="text-body-sm text-muted-foreground">{t("settings.repositories.local.browser")}</p>
      </SettingsGroup>
    );
  }
  return <OnThisComputer paths={paths} />;
}

function OnThisComputer({ paths }: { paths: string[] }) {
  const [status, setStatus] = useState<AiLocalStatus | null>(null);
  const [roots, setRoots] = useState<AiLocalRoot[]>([]);
  const [busy, setBusy] = useState(true);
  /** The app has no issue planning here (an older build, or a server it doesn't trust with it). */
  const [unavailable, setUnavailable] = useState(false);
  /** Bumped to ask the app again (Check, or after an action). */
  const [asked, setAsked] = useState(0);
  const key = paths.join("\n");
  // What the app says now: the program, the consent, each folder.
  useEffect(() => {
    let live = true;
    Promise.all([aiLocalDetect(), aiLocalInspect(key ? key.split("\n") : [])])
      .then(([s, r]) => {
        if (!live) return;
        setUnavailable(false);
        setStatus(s ?? null);
        setRoots(r ?? []);
      })
      .catch(() => live && setUnavailable(true))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [key, asked]);
  const check = () => {
    setBusy(true);
    setAsked(n => n + 1);
  };
  const act = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      toastError(e);
    }
    check();
  };
  const program = status?.program ?? null;
  const consent = status?.consent ?? null;
  if (unavailable) {
    return (
      <SettingsGroup id="local-planning" title={t("settings.repositories.local.title")} keywords={t("settings.categories.repositories.keywords")}>
        <p className="text-body-sm text-muted-foreground">{t("settings.repositories.local.unavailable")}</p>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup
      id="local-planning"
      title={t("settings.repositories.local.title")}
      description={t("settings.repositories.local.description")}
      keywords={t("settings.categories.repositories.keywords")}
      actions={
        <Button variant="outline" size="sm" disabled={busy} onClick={check}>
          {t("settings.repositories.local.check")}
        </Button>
      }
    >
      <SettingsRow
        label={t("settings.repositories.local.program")}
        hint={program?.version && program.missing.length === 0 ? <span className="[overflow-wrap:anywhere]">{t("settings.repositories.local.foundAt", { path: program.path })}</span> : undefined}
      >
        <p aria-live="polite" className="min-w-0 text-body-sm [overflow-wrap:anywhere]">
          {!status && busy
            ? t("settings.repositories.local.checking")
            : !program?.version
              ? t("settings.repositories.local.notFound")
              : program.missing.length > 0
                ? t("settings.repositories.local.outdated", { flags: program.missing.join(", ") })
                : t("settings.repositories.local.found", { version: program.version })}
        </p>
      </SettingsRow>
      {program?.version && (
        <SettingsRow label={t("settings.repositories.local.runs")} hint={consent ? (consent.auto ? t("settings.repositories.local.consentAuto") : t("settings.repositories.local.consentManual")) : t("settings.repositories.local.consentNone")}>
          <div className="flex flex-wrap gap-2">
            {!consent && (
              <Button size="sm" disabled={busy} onClick={() => void act(() => aiLocalConsent(false))}>
                {t("settings.repositories.local.allowManual")}
              </Button>
            )}
            {!consent?.auto && (
              <Button size="sm" variant={consent ? "default" : "outline"} disabled={busy} onClick={() => void act(() => aiLocalConsent(true))}>
                {t("settings.repositories.local.allowAuto")}
              </Button>
            )}
            {consent?.auto && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => aiLocalConsent(false))}>
                {t("settings.repositories.local.onlyManual")}
              </Button>
            )}
            {consent && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await aiLocalRevoke();
                    toast.success(t("settings.repositories.local.revoked"));
                  })
                }
              >
                {t("settings.repositories.local.revoke")}
              </Button>
            )}
          </div>
        </SettingsRow>
      )}
      <SettingsRow label={t("settings.repositories.local.folders")}>
        {roots.length === 0 ? (
          <p className="text-body-sm text-muted-foreground">{t("settings.repositories.local.noFolders")}</p>
        ) : (
          <ul className="grid min-w-0 gap-2">
            {roots.map(r => (
              <li key={r.root} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 text-body-sm [overflow-wrap:anywhere]">{r.root}</span>
                {r.allowed ? (
                  <Chip variant="dot" tone={r.repo?.dirty ? "warning" : "success"} wrap>
                    {r.repo
                      ? [r.repo.branch, r.repo.head?.slice(0, 7), r.repo.dirty ? t("settings.repositories.local.dirty") : null].filter(Boolean).join(" · ") || t("settings.repositories.local.readable")
                      : t("settings.repositories.local.notGit")}
                  </Chip>
                ) : (
                  <>
                    <Chip variant="dot" tone="neutral">
                      {t("settings.repositories.local.notAllowed")}
                    </Chip>
                    <Button size="sm" variant="outline" disabled={busy} aria-label={t("settings.repositories.local.allowFor", { path: r.root })} onClick={() => void act(() => codeAllowRoot(r.root))}>
                      {t("settings.repositories.local.allow")}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
