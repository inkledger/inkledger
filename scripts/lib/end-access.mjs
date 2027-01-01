// What a dump must not let in again, in one place: the app's restore (api/backup.ts), the scripts that load
// a dump (docker-ops.mjs) and whoever does it by hand (docs/it/runbook-restore.md):
//   node scripts/end-access.mjs | docker exec -i <db> psql -v ON_ERROR_STOP=1 --single-transaction -U inkledger -d inkledger

/** Now, as the tables keep times: milliseconds. */
const NOW = "(extract(epoch from now()) * 1000)::bigint";
/** Run when the table is there: an older dump may lack what came with a later version. Schema-qualified: a dump's SQL empties the search path. */
const when = (table, sql) => `DO $$ BEGIN IF to_regclass('public.${table}') IS NOT NULL THEN ${sql} END IF; END $$;\n`;

/**
 * Sessions, remembered devices, Outlook add-in keys and unused invite links go; agent keys and SCIM tokens
 * stay listed, as revoked (one revoked before keeps its date); links shared so far stop, for every account
 * (one without settings too), on a generation above any used: the seconds since 2027, more at each restore.
 */
export const END_ACCESS =
  when("remembered_devices", "DELETE FROM public.remembered_devices;") +
  when("sessions", "DELETE FROM public.sessions;") +
  when("mail_addin_keys", "DELETE FROM public.mail_addin_keys;") +
  when("invites", "DELETE FROM public.invites WHERE used_at IS NULL;") +
  when("agent_keys", `UPDATE public.agent_keys SET revoked_at = ${NOW} WHERE revoked_at IS NULL;`) +
  when("scim_tokens", `UPDATE public.scim_tokens SET revoked_at = ${NOW} WHERE revoked_at IS NULL;`) +
  "DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'share_link_generation') THEN " +
  "INSERT INTO public.settings (user_id, share_link_generation) SELECT id, (extract(epoch from now()) - 1798761600)::int FROM public.users " +
  "ON CONFLICT (user_id) DO UPDATE SET share_link_generation = greatest(public.settings.share_link_generation + 1, excluded.share_link_generation); END IF; END $$;\n";

/** What opens an account now, a line each ("sessions <id>"), for psql -At on its input: never a secret, only what the tables keep (hashes and ids). */
export const LIVE_ACCESS = [
  ["sessions", "SELECT 'sessions ' || id FROM public.sessions WHERE expires_at > extract(epoch from now()) * 1000"],
  ["remembered_devices", "SELECT 'remembered_devices ' || id FROM public.remembered_devices WHERE expires_at > extract(epoch from now()) * 1000"],
  ["mail_addin_keys", "SELECT 'mail_addin_keys ' || key_hash FROM public.mail_addin_keys"],
  ["invites", "SELECT 'invites ' || id FROM public.invites WHERE used_at IS NULL AND expires_at > extract(epoch from now()) * 1000"],
  ["agent_keys", "SELECT 'agent_keys ' || key_hash FROM public.agent_keys WHERE revoked_at IS NULL"],
  ["scim_tokens", "SELECT 'scim_tokens ' || token_hash FROM public.scim_tokens WHERE revoked_at IS NULL"],
  ["identity_providers", "SELECT 'identity_providers ' || id FROM public.identity_providers WHERE disabled_at IS NULL"],
  ["settings", "SELECT 'settings ' || user_id || ' ' || share_link_generation FROM public.settings"],
]
  .map(([table, sql]) => `SELECT ${"$q$"}${sql}${"$q$"} WHERE to_regclass('public.${table}') IS NOT NULL \\gexec\n`)
  .join("");

/** Something that opened an account when the dump was made no longer does, or nobody can say: loading it back must end access. */
export const accessEnded = (then, now) => {
  if (!then || !now) return true;
  const still = new Set(now);
  return then.some((line) => !still.has(line));
};
