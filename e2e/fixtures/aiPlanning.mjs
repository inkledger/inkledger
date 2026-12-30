// Issue planning for the visual sweep and the geometry scan (docs/work/ai-layer.md §8): a scope for the
// LONG project with long paths and house rules, a plan on LONG-1000 (its second version, long texts in
// every part) and a run on LONG-1001 that ended without a plan, so the issue section and Settings › AI's
// scopes and runs are drawn with dense content. No run under way: it would keep the page busy.
// Batch 5 too: Claude on, Mario's own key and policy, two organisation keys with long names (one
// turned off) and people on them, this month's use by every payer, and the organisation's caps.
// The repositories people's agents read (docs/work/reference-code.md) in the states a copy has today, as
// the runner of `repoRunner` reports them: start it with the server, or they all wait for one.
import { sealedFor } from "../harness.mjs";
import { codeRunner, COMMIT, FINGERPRINT, HOST_KEY } from "./codeRunner.mjs";

const BASE = "https://jira.example.it";

const PLAN = {
  summary:
    "Ricalcolare le giacenze negative con il nuovo calcolo dei lotti e una riconciliazione notturna che confronta i movimenti del magazzino con quelli della contabilità, senza toccare le API pubbliche esistenti.",
  feasibility: { verdict: "risky", why: "Il calcolo dei lotti tocca tre servizi e la riconciliazione notturna gira sullo stesso database della produzione: serve una finestra di manutenzione concordata." },
  limits: ["I lotti chiusi prima della migrazione del 2024 non hanno lo storico dei movimenti e restano fuori dal ricalcolo.", "La riconciliazione non copre i magazzini esterni collegati via EDI."],
  regressions: [
    { area: "Servizio di magazzino e sincronizzazione notturna dei lotti con la contabilità generale", risk: "Il ricalcolo può bloccare le tabelle dei movimenti durante l'orario di lavoro e rallentare le spedizioni.", likelihood: "high", mitigation: "Eseguirlo a blocchi di mille lotti con un limite di tempo per blocco e un interruttore per fermarlo." },
    { area: "Report delle giacenze", risk: "I totali cambiano per i lotti ricalcolati.", likelihood: "medium", mitigation: "Mostrare nel report la data dell'ultimo ricalcolo." },
  ],
  steps: [
    { title: "Aggiungere il calcolo dei lotti con lo storico dei movimenti", files: ["services/warehouse/src/main/java/it/example/warehouse/lots/LotBalanceCalculator.java", "services/warehouse/src/main/resources/db/migration/V42__lot_balance_history.sql"] },
    { title: "Riconciliazione notturna", files: ["jobs/reconciliation/nightly.ts"] },
  ],
  testsToAdd: ["Un lotto con movimenti in due magazzini diversi nello stesso giorno dà la stessa giacenza del calcolo manuale."],
  openQuestions: ["La finestra di manutenzione notturna è la stessa per tutti i magazzini o cambia per quelli esteri?"],
  filesRead: ["services/warehouse/src/main/java/it/example/warehouse/lots/LotRepository.java", "jobs/reconciliation/README.md"],
  confidence: "medium",
};

export async function seedAiPlanning(db) {
  const now = Date.now();
  const [scope] = await db.q(
    "INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, addendum, linked_projects, created_by, updated_by, created_at, updated_at) VALUES ('jira', ?, 'LONG', ?, ?, '[]', 1, 1, ?, ?) RETURNING id",
    BASE,
    JSON.stringify(["services/warehouse/src/main/resources/secrets/**", "**/*.p12", "config/production/**/credentials*.yml"]),
    "Non toccare le API pubbliche; ogni migrazione del database deve poter tornare indietro.",
    now,
    now,
  );
  const run = (key, title, status, version, at, extra = {}) =>
    db.q(
      `INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, attempts,
         playbook_version, provider, model, scope_id, result, error_code, version, created_at, started_at, finished_at)
       VALUES ('jira', ?, ?, ?, ?, 'LONG', 1, 1, ?, 'localClaude', ?, 1, 1, 'claudeCode', ?, ?, ?, ?, ?, ?, ?, ?)`,
      BASE, key, key, title, extra.trigger ?? "manual", status, extra.model ?? null, scope.id, extra.result ?? null, extra.error ?? null, version, at, at, at + 60_000,
    );
  const title = "Aggiornare la sezione giacenze negative con il nuovo calcolo dei lotti e la riconciliazione notturna";
  await run("LONG-1000", title, "done", 1, now - 9 * 86_400_000, { model: "claude-opus", result: JSON.stringify(PLAN) });
  await run("LONG-1000", title, "done", 2, now - 86_400_000, { model: "claude-opus", trigger: "assigned", result: JSON.stringify(PLAN) });
  await run("LONG-1001", "REST righe multiple per lotto", "failed", 1, now - 3_600_000, { error: "rootsUnavailable" });
  await seedAiKeys(db, now);
  await seedAiRepos(db, scope.id, now);
  await seedAiData(db, scope.id, now);
}

/**
 * Databases read on the server (Settings › AI): one whose role reads only, schema only; one with a
 * long name, rows on, and a role that may do more (long object names); one whose check failed.
 * Stand-in sealed passwords.
 */
async function seedAiData(db, scopeId, now) {
  const source = (name, host, database, login, o = {}) =>
    db.q(
      `INSERT INTO ai_data_sources (name, host, port, database, login, sealed_password, ssl_mode, allow_tables, deny_tables, masked_columns, rows_enabled, row_cap, statement_timeout_ms, status, check_report, checked_at, error_code, created_by, created_at, updated_at)
       VALUES (?, ?, 5432, ?, ?, 'stand-in', ?, ?, ?, ?, ?, ?, 5000, ?, ?, ?, ?, 1, ?, ?) RETURNING id`,
      name, host, database, login, o.ssl ?? "verify-full", JSON.stringify(o.allow ?? []), JSON.stringify(o.deny ?? []), JSON.stringify(o.masked ?? []), o.rows ?? false, o.cap ?? 100,
      o.status ?? "new", o.report ? JSON.stringify(o.report) : null, o.status && o.status !== "new" ? now - 3_600_000 : null, o.error ?? null, now, now,
    );
  const [orders] = await source("Ordini", "10.20.0.15", "ordini", "inkledger_ai", { status: "ok", deny: ["public.utenti"], masked: ["email"], report: { findings: [], serverVersion: "17.2" } });
  const [warehouse] = await source("Magazzino centrale e contabilità di gruppo con riconciliazione notturna dei lotti", "postgres-magazzino.reparto-logistica.example.internal", "magazzino_contabilita_produzione", "inkledger_pianificazione_lettura", {
    status: "unsafe",
    rows: true,
    cap: 250,
    allow: ["magazzino.*", "contabilita.movimenti_di_magazzino_riconciliati"],
    deny: ["magazzino.credenziali_fornitori"],
    masked: ["magazzino.fornitori.iban", "email", "telefono"],
    report: {
      serverVersion: "16.4",
      findings: [
        { code: "tableWrite", names: ["magazzino.movimenti_di_magazzino_riconciliati_per_lotto", "magazzino.giacenze_negative_storiche", "contabilita.registrazioni_di_chiusura_mensile"], more: 12 },
        { code: "schemaCreate", names: ["public"], more: 0 },
        { code: "maskedReadable", names: ["magazzino.fornitori.iban"], more: 0 },
      ],
    },
  });
  await source("Fatture", "fatture.example.internal", "fatture", "lettura", { status: "failed", error: "tls", ssl: "verify-full" });
  await db.q("INSERT INTO ai_scope_data_sources (scope_id, data_source_id) VALUES (?, ?), (?, ?)", scopeId, orders.id, scopeId, warehouse.id);
}

// Addresses that need no name looked up, on a network a test never reaches.
const HOST = "10.0.0.7";
const REPOS = {
  ready: `ssh://git@${HOST}:22/piattaforma/servizi/integrazioni/magazzino-e-contabilita-generale.git`,
  failed: `ssh://git@${HOST}:22/team/jobs.git`,
  behind: `https://${HOST}/portale/area-riservata.git`,
  confirm: `https://${HOST}/archivio/documenti.git`,
  unassigned: `https://${HOST}/acme/mobile.git`,
};
/** The branch's last commit in every copy the runner reports. */
const COMMITTED = "2026-12-29T09:00:00.000Z";

/** The runner these repositories were seeded for: what it finds at each address is what their rows say already. */
export async function repoRunner() {
  const runner = await codeRunner();
  runner.trouble.set(REPOS.failed, { ready: null, error: "repoAuth" });
  runner.trouble.set(REPOS.behind, { error: "repoUnreachable" });
  return runner;
}

/**
 * Repositories people read (Settings › Repositories, Agent access, Cluster), one for each state that stays
 * by itself: up to date (with a long name and branch), failed, behind, to confirm at a new address, and open
 * to nobody. One being prepared is asked about every few seconds: the page would never be at rest.
 */
async function seedAiRepos(db, scopeId, now) {
  const [owner] = await db.q("SELECT id FROM roles WHERE key = 'owner'");
  const teams = await db.q("SELECT id FROM teams ORDER BY id LIMIT 1");
  const ready = { ready_commit: COMMIT, ready_at: Date.parse(COMMITTED), checked_at: now };
  const repo = async (name, url, { open = true, readersUrl = url, branch = null, copy = {} } = {}) => {
    const ssh = url.startsWith("ssh:");
    const row = {
      name, url, host: HOST, port: ssh ? 22 : 443, branch,
      access_kind: ssh ? "ssh" : "token",
      public_key: ssh ? `${HOST_KEY} inkledger ${name}` : "",
      key_fingerprint: ssh ? FINGERPRINT : "",
      ...(ssh ? { host_key: HOST_KEY, host_key_fingerprint: FINGERPRINT, host_key_confirmed_at: now, host_key_confirmed_by: 1 } : { access_user: "oauth2" }),
      sealed_private_key: "",
      ...(open ? { deny_globs: JSON.stringify(["config/production/**"]), readers_url: readersUrl } : {}),
      ...copy, created_by: 1, created_at: now, updated_at: now,
    };
    const [{ id }] = await db.q(`INSERT INTO ai_repositories (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")}) RETURNING id`, ...Object.values(row));
    if (ssh) await db.q("UPDATE ai_repositories SET sealed_private_key = ? WHERE id = ?", sealedFor("stand-in", `ai:repo:${id}`), id);
    else await db.q("UPDATE ai_repositories SET sealed_secret = ? WHERE id = ?", sealedFor(JSON.stringify({ host: HOST, port: 443, user: "oauth2", secret: "stand-in" }), `ai:repo-secret:${id}`), id);
    if (open) {
      await db.q("INSERT INTO code_repository_access (repository_id, role_id) VALUES (?, ?)", id, owner.id);
      for (const team of teams) await db.q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", id, team.id);
    }
    return id;
  };
  const branch = "release/2026-12-riconciliazione-notturna-dei-lotti";
  const shop = await repo("Servizio di magazzino e integrazione con la contabilità generale", REPOS.ready, { branch, copy: { ...ready, ready_branch: branch } });
  const jobs = await repo("Jobs", REPOS.failed, { copy: { copy_error: "repoAuth", checked_at: now } });
  await repo("Portale", REPOS.behind, { copy: { ...ready, ready_branch: "main", copy_error: "repoUnreachable" } });
  await repo("Archivio", REPOS.confirm, { readersUrl: `https://${HOST}/archivio/vecchio.git` });
  await repo("Mobile", REPOS.unassigned, { open: false });
  await db.q("INSERT INTO ai_scope_repositories (scope_id, repository_id) VALUES (?, ?), (?, ?)", scopeId, shop, scopeId, jobs);
}

const NOT = { allowed: false, modes: [] };
const OWN_OR_LOCAL = { allowed: true, modes: ["personal", "localModel"] };

/** Claude's keys and use (Settings › AI): never opened by the sweep, so the sealed values are stand-ins. */
async function seedAiKeys(db, now) {
  await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.providers', ?, ?)", JSON.stringify({ ollama: { enabled: true }, claude: { enabled: true, model: "claude-opus-5-5", effort: "medium" } }), now);
  await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.budgets', ?, ?)", JSON.stringify({ runsPerUserDay: 40, unitsPerUserMonth: 2_500_000, unitsPerOrgKeyMonth: 12_000_000, orgUnitsMonth: 50_000_000 }), now);
  // Mario's own policy: his key or the local model everywhere, issue planning on his Claude Code as the owner's.
  await db.q(
    "INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (1, ?, ?, 'manual', ?)",
    JSON.stringify(["personal", "localClaude", "localModel"]),
    JSON.stringify({ tidy: OWN_OR_LOCAL, summary: OWN_OR_LOCAL, idea: OWN_OR_LOCAL, planner: OWN_OR_LOCAL, deskChat: OWN_OR_LOCAL, planning: { allowed: true, modes: ["localClaude"] }, chatAgent: NOT }),
    now,
  );
  await db.q(
    "INSERT INTO ai_user_settings (user_id, sealed_key, key_last4, key_verified_at, updated_at) VALUES (1, 'stand-in', 'wxyz', ?, ?) ON CONFLICT (user_id) DO UPDATE SET sealed_key = 'stand-in', key_last4 = 'wxyz', key_verified_at = excluded.key_verified_at",
    now,
    now,
  );
  const [team] = await db.q(
    "INSERT INTO ai_org_keys (name, sealed_key, key_last4, monthly_unit_cap, disabled, key_verified_at, created_by, created_at, updated_at) VALUES (?, 'stand-in', 'k7Qz', 8000000, false, ?, 1, ?, ?) RETURNING id",
    "Squadra applicazioni mobili e integrazione magazzino con la contabilità generale",
    now,
    now,
    now,
  );
  await db.q(
    "INSERT INTO ai_org_keys (name, sealed_key, key_last4, monthly_unit_cap, disabled, key_verified_at, created_by, created_at, updated_at) VALUES ('Backend', 'stand-in', 'b4Rt', NULL, true, NULL, 1, ?, ?)",
    now,
    now,
  );
  await db.q("INSERT INTO ai_org_key_users (user_id, org_key_id) SELECT id, ? FROM users ORDER BY id LIMIT 6", team.id);
  const d = new Date(now);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const use = (feature, provider, paidBy, orgKeyId, runs, input, output) =>
    db.q(
      "INSERT INTO ai_usage_daily (day, user_id, feature, provider, paid_by, org_key_id, runs, input_units, output_units) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)",
      day, feature, provider, paidBy, orgKeyId, runs, input, output,
    );
  await use("planning", "claude", "org", team.id, 14, 3_840_000, 612_000);
  await use("tidy", "claude", "personal", 0, 128, 1_204_500, 380_250);
  await use("planning", "claudeCode", "localClaude", 0, 9, 2_100_000, 310_000);
  await use("summary", "ollama", "localModel", 0, 31, 220_000, 64_000);
}
