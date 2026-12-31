import { failureText } from "@/lib/errorText";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { useState } from "react";
import { Download, KeyRound, Link2, LogOut, Pencil, RefreshCw, ShieldOff } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";
import { initials } from "@/lib/initials";
import {
  SettingsGroup,
  SettingsRow,
} from "@/components/settings/SettingsGroup";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useConnections, useProviderName } from "@/hooks/useConnections";
import { t } from "@/i18n";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChangePasswordForm } from "@/components/auth/ChangePasswordForm";
import { surface, surfaceFace } from "@/components/app/surface";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { RenameForm } from "@/components/settings/RenameForm";
import { roleLabel } from "@/components/settings/roleLabel";
import { forgetAccountData } from "@/lib/accountData";

export function AccountSection() {
  const provider = useProviderName();
  const { user } = useAuth();
  const [changing, setChanging] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // Closing over a changed name asks first (a saved or untouched one closes at once).
  const renameGuard = useDirtyClose(() => setRenaming(false));
  const trackers = useConnections().data ?? [];
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const rename = trpc.auth.rename.useMutation({
    onSuccess: () => {
      void utils.auth.invalidate();
      void utils.users.list.invalidate();
      setRenaming(false);
      toast.success(t("settings.users.renamed"));
    },
  });
  const reimport = trpc.worklogs.reimport.useMutation({
    onSuccess: r => {
      void utils.invalidate();
      toast.success(t("settings.account.imported", { count: r.imported, provider }));
    },
    onError: e =>
      toast.error(t("settings.account.importFailed", { message: failureText(e) })),
  });
  const logout = trpc.auth.logout.useMutation({
    onSuccess: () => {
      queryClient.clear();
      forgetAccountData();
      void navigate("/login", { replace: true, state: { signedOut: true } });
    },
    onError: () => toast.error(t("settings.account.signOutFailed")),
  });
  // Signs out too: what is left of the session would only lead back here.
  const forget = trpc.auth.forget.useMutation({
    onSuccess: () => logout.mutate(),
    onError: () => toast.error(t("settings.account.forgetFailed")),
  });

  return (
    <>
      <SettingsGroup
        id="account-profile"
        title={t("settings.account.signIn")}
        keywords={`${t("settings.account.profileKeywords")} ${t("settings.account.signInKeywords")}`}
      >
        <div className="flex items-center gap-4">
          {/* The avatar clips its picture: it stands on a wrapper. */}
          <span {...surface("picture", { role: "wrap" })} className="shrink-0 rounded-full">
            <Avatar {...surfaceFace()} className="h-12 w-12">
              {user?.avatarUrl && <AvatarImage src="/api/me/avatar" alt="" />}
              <AvatarFallback className="bg-primary-soft font-medium text-primary-strong">
                {user ? initials(user.displayName) : "?"}
              </AvatarFallback>
            </Avatar>
          </span>
          <div className="min-w-0">
            <p className="truncate font-semibold">{user?.displayName ?? "—"}</p>
            <p className="truncate text-body-sm text-muted-foreground">
              {user?.username ?? "—"} ·{" "}
              {user?.role === "admin"
                ? t("settings.users.admin")
                : user?.roles.map(roleLabel).join(", ") || t("settings.users.noRole")}
            </p>
          </div>
        </div>
        <p className="text-body-sm text-muted-foreground">{t("settings.account.teamVisible")}</p>
        <SettingsRow label={t("settings.account.rename")} hint={t("settings.account.renameHint")}>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              rename.reset();
              renameGuard.markDirty(false);
              setRenaming(true);
            }}
          >
            <Pencil />
            {t("settings.account.renameButton")}
          </Button>
        </SettingsRow>
        {renameGuard.confirm}
        <Dialog open={renaming} onOpenChange={renameGuard.onOpenChange}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("settings.account.rename")}</DialogTitle>
              <DialogDescription>{t("settings.account.renameHint")}</DialogDescription>
            </DialogHeader>
            {renaming && user && (
              <RenameForm
                initial={{ displayName: user.displayName, username: user.username ?? "" }}
                pending={rename.isPending}
                error={rename.error}
                onDirty={renameGuard.markDirty}
                onSubmit={v => rename.mutate(v)}
              />
            )}
          </DialogContent>
        </Dialog>
        <SettingsRow
          label={t("settings.account.changePassword")}
          hint={t("settings.account.changePasswordHint")}
        >
          <Button variant="outline" size="sm" onClick={() => setChanging(true)}>
            <KeyRound />
            {t("settings.account.changePasswordButton")}
          </Button>
        </SettingsRow>
        {user && (
          <SettingsRow label={t("settings.account.exportData")} hint={t("settings.account.exportDataHint")}>
            <Button asChild variant="outline" size="sm">
              {/* Anyone's own, streamed by the server (api/gdpr/routes.ts). */}
              <a href={`/api/users/${user.id}/export`} download>
                <Download />
                {t("settings.account.exportDataButton")}
              </a>
            </Button>
          </SettingsRow>
        )}
        <Dialog open={changing} onOpenChange={setChanging}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("settings.account.changePassword")}</DialogTitle>
              <DialogDescription>
                {t("settings.account.changePasswordHint")}
              </DialogDescription>
            </DialogHeader>
            <ChangePasswordForm
              username={user?.username}
              onDone={() => {
                setChanging(false);
                toast.success(t("settings.account.passwordChanged"));
              }}
            />
          </DialogContent>
        </Dialog>
      </SettingsGroup>
      <SettingsGroup
        id="account-jira"
        title={t("settings.categories.connections.label")}
        keywords={t("settings.account.jiraKeywords")}
      >
        <SettingsRow
          label={trackers.length ? trackers.map(c => c.label || `${c.name} · ${c.host}`).join(", ") : t("settings.account.jiraNotConnected")}
          hint={trackers.length ? undefined : t("settings.account.jiraNone")}
        >
          <Button asChild variant="outline" size="sm">
            <Link to="/settings/connections">
              <Link2 />
              {t("settings.connections.title")}
            </Link>
          </Button>
        </SettingsRow>
      </SettingsGroup>
      {trackers.some(c => c.capabilities && "time" in c.capabilities && c.capabilities.time.mode === "entries") && (
        <SettingsGroup
          id="account-worklogs"
          title={t("settings.account.times", { provider })}
          description={t("settings.account.timesDescription", { provider })}
          keywords={t("settings.account.timesKeywords")}
        >
          <SettingsRow
            label={t("settings.account.reimport")}
            hint={t("settings.account.reimportHint", { provider })}
          >
            <Button
              variant="outline"
              size="sm"
              disabled={reimport.isPending}
              onClick={() => reimport.mutate()}
            >
              <RefreshCw
                className={reimport.isPending ? "animate-spin" : undefined}
              />
              {reimport.isPending
                ? t("settings.account.importing")
                : t("settings.account.reimportButton")}
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      <SettingsGroup
        id="account-session"
        title={t("settings.account.session")}
        keywords={t("settings.account.sessionKeywords")}
      >
        <SettingsRow
          label={t("settings.account.signOut")}
          hint={t("settings.account.signOutHint")}
        >
          <Button
            variant="outline"
            size="sm"
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
          >
            <LogOut />
            {t("settings.account.signOutButton")}
          </Button>
        </SettingsRow>
        <SettingsRow
          label={t("settings.account.forget")}
          hint={t("settings.account.forgetHint")}
        >
          <Button
            variant="outline"
            size="sm"
            disabled={forget.isPending || logout.isPending}
            onClick={() => forget.mutate()}
          >
            <ShieldOff />
            {t("settings.account.forgetButton")}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
