// The audit log: who did what, when, from where. Every action the server records is named
// here with the fields of it that may be kept; anything else in what it changed is kept
// only as "[redacted]" (a secret, a token, a password hash never reaches a row or a file).

/** Who acted: a person, the server itself (a schedule), a sync pass, provisioning, the command line. */
export const AUDIT_ACTOR_KINDS = ["user", "system", "sync", "scim", "cli"] as const;
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number];

/** How it went: done, refused for lack of a permission, or failed. */
export const AUDIT_OUTCOMES = ["ok", "denied", "failed"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** What a kept field is replaced with when it isn't one of the action's own. */
export const REDACTED = "[redacted]";

/** How a sign-in happened (sso and scim are for identity providers, wired as they come). */
export const SIGN_IN_METHODS = ["password", "remembered", "invite", "activation", "sso", "scim"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

const ACCESS = ["role", "permissions", "modules", "teams"] as const;
const ROLE = ["key", "name", "scope", "permissions"] as const;

/**
 * Every action and the fields of its before/after that are kept as they are. A closed list:
 * an action not named here doesn't compile, and a field not named is redacted.
 */
export const AUDIT_ACTIONS = {
  // Signing in and the account itself
  "auth.signIn": ["method", "username"],
  "auth.signInFailed": ["method", "username", "reason"],
  "auth.signOut": [],
  "auth.passwordChanged": [],
  "account.rename": ["username", "displayName"],
  // Accounts (Settings › Users)
  "users.invite": ["username", "displayName", ...ACCESS],
  "users.reinvite": [],
  "users.setAccess": ["username", ...ACCESS],
  "users.rename": ["username", "displayName"],
  "users.resetPassword": ["username"],
  "users.setDisabled": ["username", "disabled", "provisioningEnded"],
  "users.setBreakGlass": ["username", "breakGlass"],
  // A person's data on request (api/gdpr): never their name, only their id as the target
  "users.exportData": ["self"],
  "users.erase": ["erased", "rows", "connections", "auditPseudonymised"],
  // Single sign-on (Settings › Single sign-on) and what identity providers do here
  "sso.createProvider": ["kind", "name", "issuer", "jitEnabled", "enforced", "disabled", "access"],
  "sso.updateProvider": ["kind", "name", "issuer", "jitEnabled", "enforced", "disabled", "access", "clientChanged"],
  "sso.removeProvider": ["kind", "name", "access"],
  "sso.setEnforced": ["name", "enforced"],
  "sso.createScimToken": ["provider", "label"],
  "sso.revokeScimToken": ["provider", "label"],
  // Agent keys (api/agent): a coding agent reading the user's issues
  "agentKeys.create": ["label", "scopes"],
  "agentKeys.revoke": ["label"],
  "agentKeys.revokeSelf": ["label"],
  // The Outlook add-in's key (Settings › Outlook): made, replaced or revoked, never the key
  "mails.newAddinKey": ["replaced"],
  "mails.revokeAddinKey": [],
  // My work vs. Claude's on issues tracked from Claude Code (docs/work/agent-activity.md): measuring on or off, an app counted as testing, who may see it
  "agentActivity.setOn": ["on"],
  "agentActivity.setTesting": ["appId", "testing"],
  "agentActivity.removeApp": ["appId"],
  "agentActivity.grant": ["viewerId"],
  "agentActivity.revoke": ["viewerId"],
  // What an agent key wrote on a tracker as the user (api/agent/issueWrite.ts): never the comment's text
  "agentIssues.comment": ["issueKey", "connectionId", "commentId"],
  "agentIssues.transition": ["issueKey", "connectionId", "transitionId", "toStatus", "to"],
  // A release version added (set_fix_version): which one and whether it was made, never more than its id
  "agentIssues.version": ["issueKey", "connectionId", "versionId", "created", "alreadySet"],
  // A file attached (add_attachment): its id on the tracker and its size, never its name
  "agentIssues.attachment": ["issueKey", "connectionId", "attachmentId", "size"],
  // A new issue: its key, where and of which type, never its summary or description
  "agentIssues.create": ["issueKey", "connectionId", "project", "type"],
  // Time logged for a session that already happened (log_work): how long, never the comment
  "agentIssues.worklog": ["issueKey", "connectionId", "worklogId", "seconds"],
  // A worklog corrected or deleted for the user (edit_worklog, delete_worklog): how long it was and is, never the comment
  "agentIssues.worklogEdit": ["issueKey", "connectionId", "worklogId", "seconds"],
  "agentIssues.worklogDelete": ["issueKey", "connectionId", "worklogId", "seconds"],
  // Ties between existing issues and their watchers (api/agent/issueTies.ts): which issues and which link, never names
  "agentIssues.link": ["issueKey", "connectionId", "otherKey", "typeId", "direction"],
  "agentIssues.unlink": ["issueKey", "connectionId", "otherKey", "typeId", "linkId"],
  "agentIssues.parent": ["issueKey", "connectionId", "parentKey", "fromKey"],
  // Someone added or removed as a watcher: their id on the tracker, never their name
  "agentIssues.watcher": ["issueKey", "connectionId", "action", "watcherId"],
  // A write an agent asked for, held until the user approves or rejects it in the app (api/agent/writeRequests.ts)
  "agentIssues.request": ["issueKey", "connectionId", "write", "requestId", "toStatus", "seconds"],
  "agentIssues.approve": ["issueKey", "write", "requestId", "agentKeyId", "edited"],
  "agentIssues.reject": ["issueKey", "write", "requestId", "agentKeyId"],
  // A team's status advance rules (Settings › Status advance), set by its lead
  "statusPolicies.setTeam": ["teamId", "trackerType", "projectKey", "situation", "targetStatusName", "allowBackward"],
  "statusPolicies.removeTeam": ["teamId", "trackerType", "projectKey", "situation", "targetStatusName"],
  // A coding agent's timers (api/agent/timers.ts): a session tracking an issue, letting it go, the server stopping it once the work is done
  "agentTimers.track": ["issueKey", "connectionId", "status", "mode", "from"],
  "agentTimers.release": ["issueKey", "stop", "stopped", "pending"],
  "agentTimers.autoStop": ["issueKey", "connectionId", "requestId"],
  "sso.accountCreated": ["username", "provider", "role", "permissions", "teams"],
  "sso.accessSynced": ["username", "provider", "role", "permissions", "teams"],
  // SCIM writes; a refused one (outcome "denied") keeps the status and scimType it was answered with
  "scim.createUser": ["username", "userName", "active", "status", "scimType"],
  "scim.replaceUser": ["username", "userName", "active", "provisioningEnded", "status", "scimType"],
  "scim.patchUser": ["username", "userName", "active", "provisioningEnded", "status", "scimType"],
  "scim.deactivateUser": ["username", "userName", "active", "provisioningEnded", "status", "scimType"],
  "scim.reactivateUser": ["username", "userName", "active", "provisioningEnded"],
  "scim.createGroup": ["name", "status", "scimType"],
  "scim.updateGroup": ["name", "status", "scimType"],
  "scim.deleteGroup": ["name", "status", "scimType"],
  // Roles and teams (Settings › Users, Settings › Teams)
  "roles.create": ROLE,
  "roles.update": ROLE,
  "roles.remove": ROLE,
  "teams.create": ["name"],
  "teams.rename": ["name"],
  "teams.remove": ["name"],
  "teams.setMember": ["team", "username", "role"],
  "teams.removeMember": ["team", "username", "role"],
  // One's own settings
  "settings.update": [
    "dailyTargetSeconds",
    "weeklyTargetSeconds",
    "timerAlertMinutes",
    "notifyEnabled",
    "idleMinutes",
    "themeColor",
    "themeVariant",
    "themeContrast",
    "allowedLinkDomains",
    "backdropVisibility",
    "overlapPolicy",
    "dashboardNight",
    "pinboardOnBoard",
    "pinboardInMenu",
    "pinboardWidget",
    "todosInMenu",
    "todosWidget",
    "todosHotCorner",
    "clusterInMenu",
    "shareLinkMinutes",
    "agentCommand",
    "mailCopies",
    "mailCopiesConsent",
  ],
  "settings.revokeShareLinks": [],
  // Server settings
  "info.addHosts": ["hosts"],
  "info.setAccess": ["tailscaleHost", "tailscalePort", "customHosts"],
  "audit.setRetention": ["days"],
  // Alerts (the webhook's URL is a secret: only its host is kept)
  "alerts.setWebhook": ["host", "format", "removed"],
  "alerts.test": ["host"],
  // Connections to trackers and time sinks
  "connections.add": ["type", "label", "baseUrl", "selfHosted"],
  "connections.reconnect": ["type", "baseUrl"],
  "connections.allowWrites": ["allowed"],
  "connections.standIn": ["trackerId"],
  "connections.setExcluded": ["count"],
  "connections.setWebhook": ["on"],
  "connections.setOption": ["key", "value"],
  "connections.rename": ["label"],
  "connections.archive": [],
  // The Store, licences and modules
  "store.requestLicense": ["product", "locale"],
  "store.checkout": ["product", "method"],
  "store.claimPaid": ["product"],
  "store.install": ["product"],
  "store.restoreLicense": [],
  "store.dismiss": ["product"],
  "modules.activate": ["product"],
  "modules.deactivate": ["product"],
  "modules.acceptToken": ["product"],
  "modules.removeLicense": ["id", "product"],
  "modules.uninstall": ["id"],
  // A package from a file (Settings › Extras): over which version, and whether an older one was forced in
  "modules.upload": ["id", "version", "forced", "reason"],
  "modules.setEnabled": ["id", "enabled"],
  "modules.importProgress": [],
  // A module's own settings changed by its user (from its settings panel; one event per key a minute)
  "modules.configure": ["id", "key"],
  // From the command line (api/cli.ts): closures told to a module again, sealed values sealed with the current key
  "modules.releaseClosures": ["id", "from", "deliver", "skipped"],
  "credentials.reseal": ["resealed", "unreadable"],
  // A licence that landed, given to the one person it was got for (who paid: them, an admin, a team)
  "store.grantAcquired": ["product", "moduleId", "userId", "payerKind", "payerId"],
  // Who gets a module (Settings › Store, manageStore): offered to buy, assigned (bought per person), moved
  "store.offer": ["product", "userId", "teamId"],
  "store.withdrawOffer": ["product", "userId", "teamId"],
  "store.assign": ["product", "kind", "count", "skipped", "teamId"],
  "store.reassign": ["licence", "userId"],
  // Backups
  "backup.update": ["schedule", "time", "weekday", "keep"],
  "backup.run": ["name", "scheduled"],
  "backup.restore": ["name"],
  "backup.download": ["name", "size"],
  "backup.offsiteUpdate": ["kind", "endpoint", "bucket", "prefix", "region", "accessKeyId", "keepDaily", "keepWeekly", "keepMonthly", "objectLockDays", "objectLockMode"],
  "backup.offsiteUpload": ["name", "lastOkAt", "lastError"],
  "backup.offsiteFetch": ["name", "data"],
  "backup.offsiteRestore": ["name", "data", "safety"],
  "backup.drill": ["dump", "ok", "users", "worklogs", "connections", "migrationHead", "sealedUnreadable", "error", "scheduled"],
  "backup.drillUpdate": ["weekly"],
  "restore.completed": ["name", "safety", "preRestoreLastHash", "keptOff", "ownerAgain"],
  // Reading other people's time
  "team.overview": ["from", "to"],
  "team.person": ["userId", "from", "to"],
  // Other people's issues read on the Board (oversight): who, never what (once per person and session)
  "people.issues": ["connectionId", "remoteId", "nobody"],
  "team.day": ["userId", "date"],
  // Worklogs: by the user, or by sync (one event per pass)
  "worklog.create": ["issueKey", "connectionId", "seconds", "started"],
  "worklog.update": ["issueKey", "connectionId", "seconds", "started"],
  "worklog.delete": ["issueKey", "connectionId", "seconds"],
  "worklog.restore": ["issueKey", "connectionId", "seconds", "started"],
  "worklog.resolveConflict": ["issueKey", "keep"],
  "worklog.sync": ["connectionId", "imported", "deleted", "upserted", "removed", "initial"],
  "worklog.replay": ["connectionId", "synced", "failed", "remaining"],
  // Feedback (the Feedback page): ids, types, states and counts, never what was written
  "feedback.create": ["type", "shared"],
  "feedback.share": ["shareScreenshot"],
  "feedback.comment": ["origin"],
  "feedback.setStatus": ["from", "to"],
  "feedback.export": ["format", "rows", "scope"],
  "feedback.setSharing": ["enabled"],
  "feedback.sendNow": ["sent", "refused", "failed"],
  "feedback.forward": ["sent", "refused", "failed", "updated"],
  // Chats about an issue: ids and counts, never what was written
  "chat.open": ["members"],
  "chat.members.add": ["added"],
  "chat.leave": [],
  "chat.message.remove": [],
  "chat.publish": ["issueKey", "connectionId"],
  "chat.aiJoin": ["hostId"],
  "chat.aiHost": ["hostId"],
  "chat.aiLeave": [],
  "chat.aiAsk": ["runId"],
  // The Cluster page: the canary's light switch (serving the app, or a link to production)
  "cluster.setCanary": ["enabled"],
  // The AI layer (docs/work/ai-layer.md): switches, providers (an address's origin only), policies, a person's own settings
  "ai.admin.setSwitch": ["enabled"],
  "ai.admin.setProviders": ["ollamaEnabled", "ollamaUrl", "ollamaModel", "ollamaChatModel", "claudeEnabled", "claudeModel", "claudeEffort"],
  "ai.admin.setBudgets": ["runsPerUserDay", "unitsPerUserMonth", "unitsPerOrgKeyMonth", "orgUnitsMonth"],
  "ai.orgKeys.create": ["name", "last4", "monthlyUnitCap", "kind"],
  "ai.orgKeys.rotate": ["name", "last4", "kind", "stoppedRuns"],
  "ai.orgKeys.update": ["name", "monthlyUnitCap", "disabled", "stoppedRuns"],
  "ai.orgKeys.delete": ["name", "last4", "stoppedRuns"],
  "ai.orgKeys.assign": ["name", "userIds"],
  "ai.orgKeys.test": ["name", "last4", "ok", "kind"],
  "ai.me.setKey": ["last4", "kind"],
  "ai.me.removeKey": ["last4", "removed"],
  "ai.admin.testOllama": ["ollamaUrl", "ok", "kind"],
  "ai.policies.upsert": ["roleId", "userId", "modes", "features", "planningTrigger", "budgets"],
  "ai.policies.delete": ["roleId", "userId"],
  "ai.me.setPrefs": ["autoPlanOptOut"],
  "ai.scopes.upsert": ["tracker", "projectKey", "denyGlobs", "addendum", "linkedProjects", "repositoryIds", "dataSourceIds"],
  "ai.repos.create": ["name", "host", "port", "branch", "keySource", "keyFingerprint", "problem"],
  "ai.repos.update": ["name", "host", "port", "branch", "stoppedRuns", "problem", "roleIds", "teamIds"],
  "ai.repos.rotateKey": ["name", "keyFingerprint", "keySource", "stoppedRuns", "problem"],
  "ai.repos.delete": ["name", "host", "keyFingerprint", "stoppedRuns"],
  "ai.repos.hostKeys": ["host", "port", "shown", "problem"],
  "ai.repos.pinHostKey": ["hostKeyFingerprint"],
  "ai.repos.test": ["host", "commit", "problem"],
  "ai.repos.setAccess": ["name", "roleIds", "teamIds", "denyGlobs"],
  // Which paths became readable or stopped being so: their globs, never what is in them
  "ai.repos.setDeny": ["name", "added", "removed", "problem"],
  "ai.repos.acceptHistory": ["name", "same", "commit", "roleIds", "teamIds", "stoppedRuns"],
  "ai.repos.refresh": ["name"],
  // The server's copies of the repositories (docs/work/reference-code.md): who read which one, the first time in a day, never what
  "code.read": ["name"],
  "code.setMine": ["on"],
  "ai.dataSources.create": ["name", "host", "port", "database", "login", "sslMode", "rowsEnabled", "allowTables", "denyTables", "maskedColumns", "problem"],
  "ai.dataSources.update": ["name", "host", "port", "database", "login", "sslMode", "rowsEnabled", "allowTables", "denyTables", "maskedColumns", "passChanged", "stoppedRuns", "problem"],
  "ai.dataSources.test": ["host", "database", "login", "status", "findings", "problem"],
  "ai.dataSources.delete": ["name", "host", "database", "login", "stoppedRuns"],
  "ai.scopes.delete": ["tracker", "projectKey", "cancelledRuns"],
  // Issue planning: the issue's key and how a run went, never what it read or wrote
  "aiPlanning.analyse": ["issueKey", "force", "outcome", "payMode"],
  "aiPlanning.cancel": ["issueKey", "status"],
  "aiPlanning.stop": ["issueKey", "status"],
  "aiPlanning.retry": ["issueKey", "outcome"],
  "aiPlanning.publish": ["issueKey", "version", "commentId"],
  // Issue work (docs/work/issue-work.md): ids, keys and outcomes, never a plan's words
  "work.savePlan": ["issueKey", "kind", "number", "outcome", "status", "mergedFrom"],
  "work.classify": ["issueKey", "number", "relation", "revisionOf", "restored"],
  "work.update": ["issueKey", "number", "fields"],
  "work.saveResolution": ["issueKey", "number", "outcome", "planId", "commits"],
  "work.saveAssessment": ["issueKey", "number", "outcome", "batch", "verdict", "situation"],
  "work.move": ["from", "to", "number", "detached"],
  "work.remove": ["issueKey", "kind", "number", "detached"],
  "work.setIssue": ["issueKey", "fields"],
  "work.tags.add": ["teamId", "tag", "created"],
  "work.plan.status": ["issueKey", "number", "status", "implemented", "change", "by"],
  "work.import": ["issueKey", "created", "updated", "unchanged", "issue"],
  "work.question.answer": ["issueKey", "number", "questionId", "answered", "outcome", "via", "threadId", "messageId"],
  "work.question.forward": ["issueKey", "number", "questions", "threadId", "messageId"],
  // Questionnaires on issues (docs/work/issue-questionnaires.md): the issue, the field and what was done, never an answer's words
  "questionnaires.create": ["issueKey", "fields"],
  "questionnaires.setAnswer": ["issueKey", "fieldId", "answered", "outcome"],
  "questionnaires.replace": ["issueKey", "fields", "outcome", "blocked"],
  "questionnaires.remove": ["issueKey", "answers"],
  // The log itself
  "audit.export": ["format", "rows", "filters"],
  "audit.purge": ["deleted", "before", "retentionDays", "lastPurgedHash"],
} as const satisfies Record<string, readonly string[]>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const isAuditAction = (s: string): s is AuditAction => Object.hasOwn(AUDIT_ACTIONS, s);

/** Retention of the log, in days: kept at least this long, whatever is set. */
export const AUDIT_RETENTION_MIN_DAYS = 90;
export const AUDIT_RETENTION_DEFAULT_DAYS = 400;
export const AUDIT_RETENTION_MAX_DAYS = 3650;

/** The hash the first event of a chain points back to. */
export const AUDIT_GENESIS = "0".repeat(64);

/** One event as the API lists it. */
export type AuditEventView = {
  id: number;
  at: number;
  actorUserId: number | null;
  actorLabel: string;
  actorKind: AuditActorKind;
  action: string;
  outcome: AuditOutcome;
  targetType: string | null;
  targetId: string | null;
  targetOwnerUserId: number | null;
  ip: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

/** What a walk of the chain found. */
export type AuditVerifyResult =
  | { ok: true; checked: number; anchored: boolean }
  | { ok: false; checked: number; badId: number; reason: "hash" | "link" };

/** The fields changed between before and after (both kept as redacted), for the diff view. */
export function auditDiff(before: Record<string, unknown> | null, after: Record<string, unknown> | null): { field: string; before: unknown; after: unknown }[] {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort();
  return keys
    .map((field) => ({ field, before: before?.[field], after: after?.[field] }))
    .filter((d) => JSON.stringify(d.before) !== JSON.stringify(d.after) || before === null || after === null);
}
