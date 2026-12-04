import { SYSTEM_ROLES, type SystemRole } from "@contracts/accounts";
import { t } from "@/i18n";

export const isSystemRole = (key: string): key is SystemRole => (SYSTEM_ROLES as readonly string[]).includes(key);

const SYSTEM_ROLE_LABEL: Record<SystemRole, () => string> = {
  owner: () => t("settings.users.roleName.owner"),
  "it-admin": () => t("settings.users.roleName.it-admin"),
  "team-lead": () => t("settings.users.roleName.team-lead"),
  auditor: () => t("settings.users.roleName.auditor"),
  member: () => t("settings.users.roleName.member"),
};

/** A role's name: the system ones translated, the server's own as named (Users, Settings › AI). */
export const roleLabel = (r: { key: string; name: string; system: boolean }) => (r.system && isSystemRole(r.key) ? SYSTEM_ROLE_LABEL[r.key]() : r.name);
