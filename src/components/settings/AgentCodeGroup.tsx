import type { CodeSource, CodeSources } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { mediumDate } from "@/lib/dates";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { Dot } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { dateFormat, t } from "@/i18n";

/**
 * Settings › Agent access › inkledger's repositories (docs/work/reference-code.md): the reader's own
 * switch (off: work on one's own checkout), the repositories open to them, each at the commit their
 * agents read now, and why none can be read when none can. Draws nothing on a server that keeps none.
 */
export function AgentCodeGroup() {
  const utils = trpc.useUtils();
  const mine = trpc.code.mine.useQuery();
  const set = trpc.code.setMine.useMutation({ onSettled: () => void utils.code.mine.invalidate(), onError: e => toastError(e) });
  if (mine.isError)
    return (
      <SettingsGroup id="agents-code" title={t("settings.agents.code.title")}>
        <ErrorState message={errorText(mine.error)} onRetry={() => void mine.refetch()} className="py-4" />
      </SettingsGroup>
    );
  if (!mine.data || (mine.data.repositories.length === 0 && mine.data.runner === "off")) return null;
  const { on, reason, repositories } = mine.data;
  return (
    <SettingsGroup id="agents-code" title={t("settings.agents.code.title")} description={t("settings.agents.code.text")} keywords={t("settings.agents.code.keywords")}>
      <div className="grid max-w-prose gap-4" aria-busy={set.isPending || undefined}>
        {/* Nothing open to them: nothing to turn off. */}
        {reason !== "none" && (
          <SettingsRow label={t("settings.agents.code.on")} htmlFor="agent-code-on" inline hint={t("settings.agents.code.onHint")}>
            <Switch id="agent-code-on" checked={on} disabled={set.isPending} onCheckedChange={value => set.mutate({ on: value })} />
          </SettingsRow>
        )}
        <WhyNot mine={mine.data} />
        {repositories.length > 0 && (
          <ul className="hairlines-y" aria-label={t("settings.agents.code.title")}>
            {repositories.map(r => (
              <li key={r.id}>
                <ListRow wrap title={r.name} meta={[readAt(r), r.projects.join(", "), r.behind ? t("settings.agents.code.behind") : null].filter(Boolean).join(" · ")} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingsGroup>
  );
}

const readAt = (r: CodeSource) =>
  r.commit === null
    ? t("settings.agents.code.preparing")
    : t("settings.agents.code.at", { branch: r.branch ?? "", commit: r.commit.slice(0, 10), date: r.committedAt === null ? "" : dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(r.committedAt)) });

/** Why nothing can be read now, as the server says it, or until when it can; off by choice is said by the switch. */
function WhyNot({ mine: { reason, signIn, on } }: { mine: CodeSources }) {
  if (reason === "none") return <p className="text-body-sm text-muted-foreground">{t("settings.agents.code.nobody")}</p>;
  if (reason === "signInAgain") return <SignIn text={t("settings.agents.code.signInAgain")} />;
  return (
    <>
      {reason !== null && reason !== "off" && <p className="text-body-sm text-muted-foreground">{t("settings.agents.code.notNow")}</p>}
      {on && signIn?.soon && <SignIn text={t("settings.agents.code.signInSoon", { date: mediumDate(new Date(signIn.until)) })} />}
    </>
  );
}

/** The company sign-in asked again, here and back here. */
function SignIn({ text }: { text: string }) {
  const providers = trpc.sso.loginOptions.useQuery(undefined, { staleTime: 60_000 }).data?.providers ?? [];
  return (
    <div className="grid justify-items-start gap-2">
      <p className="flex items-start gap-2 text-body-sm">
        <Dot tone="warning" className="icon-first-line" />
        <span className="min-w-0">{text}</span>
      </p>
      {providers.map(p => (
        <Button key={p.id} asChild size="sm" variant="outline">
          <a href={`/api/sso/${p.id}/start?return=${encodeURIComponent("/settings/agents")}`}>{t("settings.agents.code.signInWith", { name: p.name })}</a>
        </Button>
      ))}
    </div>
  );
}
