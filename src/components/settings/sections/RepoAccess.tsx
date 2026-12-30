// How a repository of the server is reached (Settings › Repository, docs/work/reference-code.md): an
// SSH deploy key (recommended), an HTTPS token, or a user and password; and, over https, the
// certificate of an internal authority. What is typed here is sealed by the server and never comes back.
import { useEffect, type ReactNode } from "react";
import { ACCESS_KINDS, type AccessKind, type RepoCertificate, type RepositoryView } from "@contracts/code";
import { mediumDate } from "@/lib/dates";
import { t } from "@/i18n";
import { ActionRow } from "@/components/app/ActionRow";
import { Dot } from "@/components/app/Chip";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import type { AccessDraft, CaDraft, KeySource, Refused, RepoField } from "@/components/settings/repoForm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const idOf = (field: RepoField) => `repo-${field}`;

type Described = { id: string; "aria-invalid": true | undefined; "aria-describedby": string | undefined };

/** A field of these forms: its label, then its hint, or why it was refused (which takes the focus there). */
export function RepoFormField({ field, label, hint, refused, children }: { field: RepoField; label: string; hint?: string; refused: Refused; children: (described: Described) => ReactNode }) {
  const id = idOf(field);
  const bad = refused?.field === field ? refused.text : null;
  const said = bad ?? hint;
  useEffect(() => {
    if (refused?.field === field) document.getElementById(id)?.focus();
  }, [refused, field, id]);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({ id, "aria-invalid": bad ? true : undefined, "aria-describedby": said ? `${id}-said` : undefined })}
      {said && (
        <p id={`${id}-said`} role={bad ? "alert" : undefined} className={bad ? "text-caption text-danger" : "text-caption text-muted-foreground"}>
          {said}
        </p>
      )}
    </div>
  );
}

/** Something to know before going on, never by colour alone. */
export function Warned({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-body-sm">
      <Dot tone="warning" className="icon-first-line" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

// What a pasted key starts with; spelt in parts (no whole private-key header in the repository).
const KEY_PLACEHOLDER = `-----BEGIN ${["OPENSSH", "PRIVATE", "KEY"].join(" ")}-----`;

/** The kind of access, said with what it opens. */
export function AccessKindField({ kind, kinds = ACCESS_KINDS, onKind }: { kind: AccessKind; kinds?: readonly AccessKind[]; onKind: (k: AccessKind) => void }) {
  const hint = t(`settings.ai.repos.access.hint.${kind}`);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <span className="text-body-sm font-medium">{t("settings.ai.repos.access.label")}</span>
      <SegmentedControl<AccessKind> label={t("settings.ai.repos.access.label")} value={kind} onChange={onKind} options={kinds.map(k => ({ value: k, label: t(`settings.ai.repos.access.${k}`) }))} />
      {kind === "password" ? <Warned>{hint}</Warned> : <p className="text-caption text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** What the kind chosen needs: where the key comes from, or the token or password. */
export function AccessFields({ draft, onDraft, shareable, refused }: { draft: AccessDraft; onDraft: (d: AccessDraft) => void; /** The other repositories with a deploy key */ shareable: readonly RepositoryView[]; refused: Refused }) {
  const set = (patch: Partial<AccessDraft>) => onDraft({ ...draft, ...patch });
  if (draft.kind !== "ssh")
    return (
      <>
        <RepoFormField field="user" label={t(draft.kind === "token" ? "settings.ai.repos.access.userOptional" : "settings.ai.repos.access.user")} hint={draft.kind === "token" ? t("settings.ai.repos.access.userHint") : undefined} refused={refused}>
          {d => <Input {...d} autoComplete="off" spellCheck={false} maxLength={200} value={draft.user} onChange={e => set({ user: e.target.value })} />}
        </RepoFormField>
        <RepoFormField field="secret" label={t(draft.kind === "token" ? "settings.ai.repos.access.secretToken" : "settings.ai.repos.access.secretPassword")} hint={t("settings.ai.repos.access.secretHint")} refused={refused}>
          {d => <Input {...d} type="password" autoComplete="new-password" spellCheck={false} maxLength={4_000} value={draft.secret} onChange={e => set({ secret: e.target.value })} />}
        </RepoFormField>
      </>
    );
  const sources: KeySource[] = shareable.length ? ["generate", "paste", "same"] : ["generate", "paste"];
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        <span className="text-body-sm font-medium">{t("settings.ai.repos.access.source")}</span>
        <SegmentedControl<KeySource> label={t("settings.ai.repos.access.source")} value={draft.source} onChange={source => set({ source })} options={sources.map(s => ({ value: s, label: t(`settings.ai.repos.access.${s}`) }))} />
        {draft.source === "generate" && <p className="text-caption text-muted-foreground">{t("settings.ai.repos.access.generateHint")}</p>}
      </div>
      {draft.source === "paste" && (
        <RepoFormField field="privateKey" label={t("settings.ai.repos.access.privateKey")} hint={t("settings.ai.repos.access.privateKeyHint")} refused={refused}>
          {d => <Textarea {...d} rows={5} autoComplete="off" spellCheck={false} placeholder={KEY_PLACEHOLDER} value={draft.privateKey} onChange={e => set({ privateKey: e.target.value })} />}
        </RepoFormField>
      )}
      {draft.source === "same" && (
        <RepoFormField field="sameAs" label={t("settings.ai.repos.access.sameAs")} hint={t("settings.ai.repos.access.sameHint")} refused={refused}>
          {d => (
            <Select value={draft.sameAs === null ? "" : String(draft.sameAs)} onValueChange={v => set({ sameAs: Number(v) })}>
              <SelectTrigger {...d}>
                <SelectValue placeholder={t("settings.ai.repos.access.sameChoose")} />
              </SelectTrigger>
              <SelectContent>
                {shareable.map(r => (
                  <SelectItem key={r.id} value={String(r.id)}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </RepoFormField>
      )}
    </>
  );
}

/** A certificate in words: until when, or since when no more. */
const certificateSays = (c: RepoCertificate, now: number) => t(c.expiresAt < now ? "settings.ai.repos.ca.ended" : "settings.ai.repos.ca.until", { date: mediumDate(c.expiresAt) });

/** The authority of the host's certificate: the ones in use, others pasted, or the public ones again. */
export function CaField({ draft, onDraft, kept, now, refused }: { draft: CaDraft; onDraft: (d: CaDraft) => void; /** The ones in use */ kept: readonly RepoCertificate[]; now: number; refused: Refused }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <ActionRow
        className="items-start"
        actions={
          draft.mode === "keep" ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => onDraft({ mode: "paste", text: "" })}>
              {t(kept.length ? "settings.ai.repos.ca.replace" : "settings.ai.repos.ca.add")}
            </Button>
          ) : (
            <Button type="button" size="sm" variant="ghost" onClick={() => onDraft({ mode: "keep" })}>
              {draft.mode === "public" ? t("settings.ai.repos.ca.undo") : t("common.cancel")}
            </Button>
          )
        }
      >
        <p className="text-body-sm font-medium">{t("settings.ai.repos.ca.title")}</p>
        <p className="text-caption text-muted-foreground">{t(draft.mode === "public" ? "settings.ai.repos.ca.removed" : "settings.ai.repos.ca.text")}</p>
      </ActionRow>
      {draft.mode === "keep" && kept.length > 0 && (
        <>
          <ul aria-label={t("settings.ai.repos.ca.list")} className="grid gap-1">
            {kept.map((c, i) => (
              <li key={i} className="text-body-sm [overflow-wrap:anywhere]">
                {c.subject} <span className={c.expiresAt < now ? "text-danger" : "text-muted-foreground"}>· {certificateSays(c, now)}</span>
              </li>
            ))}
          </ul>
          <Button type="button" size="sm" variant="ghost" className="justify-self-start" onClick={() => onDraft({ mode: "public" })}>
            {t("settings.ai.repos.ca.remove")}
          </Button>
        </>
      )}
      {draft.mode === "paste" && (
        <RepoFormField field="ca" label={t("settings.ai.repos.ca.label")} refused={refused}>
          {d => <Textarea {...d} rows={4} autoComplete="off" spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" value={draft.text} onChange={e => onDraft({ mode: "paste", text: e.target.value })} />}
        </RepoFormField>
      )}
    </div>
  );
}
