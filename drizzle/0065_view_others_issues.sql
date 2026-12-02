-- viewOthersIssues (oversight): the Board's People filter, other people's issues read live from a
-- tracker with the viewer's own connection, never kept in the catalogue, every read audited.
-- Team leads and auditors get it; owners hold everything anyway; members don't.
UPDATE "roles" SET "permissions" = ("permissions"::jsonb || '["viewOthersIssues"]'::jsonb)::text
  WHERE "system" = 1 AND "key" IN ('team-lead', 'auditor') AND NOT ("permissions"::jsonb ? 'viewOthersIssues');
