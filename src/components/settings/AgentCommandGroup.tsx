import { useState } from "react";
import { isAgentCommand } from "@contracts/analyze";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { Input } from "@/components/ui/input";
import { useSettingsForm } from "@/hooks/useSettingsForm";
import { t } from "@/i18n";

/** Settings › Agent access: the person's own coding agent, that "Analyse" on an issue puts in the command it copies (contracts/analyze.ts). */
export function AgentCommandGroup() {
  const { data, persist } = useSettingsForm();
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? data?.agentCommand ?? "claude";
  const valid = isAgentCommand(value);
  return (
    <SettingsGroup id="agent-command" title={t("settings.repositories.agentTitle")} description={t("settings.repositories.agentDescription")}>
      <SettingsRow label={t("settings.repositories.command")} htmlFor="agent-command-line" hint={valid ? t("settings.repositories.commandHint") : <span className="text-danger">{t("server.projectPaths.badCommand")}</span>}>
        <Input
          id="agent-command-line"
          value={value}
          maxLength={200}
          className="w-full sm:w-72"
          aria-invalid={!valid}
          onChange={e => setDraft(e.currentTarget.value)}
          onBlur={() => {
            if (draft !== null && valid && draft.trim() !== data?.agentCommand) persist({ agentCommand: draft.trim() });
            setDraft(null);
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
