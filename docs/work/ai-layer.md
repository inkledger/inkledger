# Status: AI layer (Ollama + Claude), per-user AI policy, AI planning

> Progress file for the work described below (the approved plan, kept here so the work can resume in any session).

## Batches and progress
- [x] 0. Progress file (this document)
- [x] 1. Provider layer (branch `feat/ai-layer`)
- [x] 2. Gate (useAi, policies, kill switch, client gating)
- [x] 3. Planning core (3a server 4f08d443, 3b client)
- [x] 4. Local mode — implemented and gated; the real pilot run on dev :3000 is still pending (see next step)
- [x] 5. Claude API, keys, budgets — verified against the strict simulator; the live-key check is pending (no key available for tests yet)
- [ ] 6. Runner — 6a (repositories, deploy keys, scope links, Settings › Repository) done; 6b runner (entry, git, Agent SDK run, host keys, Try access, org metering) done — implemented, verified over file:// and with the real SDK against the simulator, ssh and a live key not verified; 6c deploy next
- [ ] 7. Data sources
- [ ] 8. Publish to Jira + docs
- [ ] 9. AI in the issue chat

## Checks
| Command | Scope | Result |
| ------- | ------ | ----- |
| `pnpm check` | batch 1 | ok |
| `eslint` on touched files | batch 1 | ok |
| `vitest run api/ai api/desk api/routers/notes-ai.test.ts api/routers/ideas-llm.test.ts api/workspace api/lib/env.test.ts` | batch 1 | 16 files, 144 tests ok (a first run under heavy parallel load timed out in notes-ai and cascaded; rerun alone green) |
| `pnpm lint && pnpm test && pnpm build && pnpm test:smoke` | batch 1 | ok (first load 856.8 / 266.2 KiB) |
| `PROVIDERS_READ_ONLY=1 node --test` desk-chat, ideas, ideas-list, notes-diary, notes, flowmap, issue-copy | batch 1 | 52/52 ok |
| `pnpm check`, `pnpm lint` | batch 2 client | ok |
| `pnpm test` | batch 2 client | 5069/5070; the one failure (api/store/client-limits.test.ts, a 15 s timeout under full-suite load, untouched) passes alone |
| `pnpm build && pnpm test:smoke` | batch 2 client | ok (first load 856.8 / 266.3 KiB) |
| `PROVIDERS_READ_ONLY=1 node --test` ai-gate, desk-chat, ideas, ideas-list, notes-diary, notes, flowmap, issue-copy, a11y, accounts | batch 2 client | 60/60 ok (pre-existing AI files unmodified) |
| visual sweep + geometry scan of /settings/ai and its policy dialog (6 looks, 2 densities, 1440/390; scratch run) | batch 2 client | no findings |
| `pnpm check` → `pnpm parity:update` (Settings › AI also for manageUsers-only admins) | batch 2 final | ok |
| `pnpm lint && pnpm test && pnpm build && pnpm test:smoke` | batch 2 final | ok, 410 files / 5070 tests; first load 856.8 / 266.3 KiB |
| `PROVIDERS_READ_ONLY=1 node --test` ai-gate, desk-chat, visual-sweep | batch 2 final | 11/11 ok |
| `pnpm check` → `pnpm parity:update` (i18n keys only) | batch 3b | ok |
| `pnpm lint`; vitest src/hooks, src/components, api/parity, contracts/i18n | batch 3b | ok; 40 files / 159 tests |
| `pnpm build && pnpm test:smoke` | batch 3b | ok (first load 857.0 / 266.3 KiB) |
| `PROVIDERS_READ_ONLY=1 node --test` ai-planning, ai-gate, a11y (+ `E2E_CPU_THROTTLE=4` ai-planning) | batch 3b | 7/7, 2/2 ok |
| e2e issue-copy, issue-hotkeys, issue-links, issue-chat, issue-log-end, issue-log-timer, linked-issues, manage-issue, page-errors | batch 3b | 34/34 ok |
| visual sweep + geometry (CI=true) and scratch sweep of the new pages (6 looks × 2 densities × 4 widths), scratch axe | batch 3b | no findings after two fixes (sweep action, button names) |
| `cargo test --lib`, `cargo clippy --all-targets`, `cargo fmt --check` | batch 4 Rust | 64 tests ok, 0 warnings |
| `vitest run api/ai/planning` | batch 4 server | 3 files / 23 tests ok |
| `pnpm check` → `pnpm parity:update` (4 procedures, i18n keys, additive only); audit redaction snapshot (+aiPlanning.stop) | batch 4 final | ok |
| `pnpm lint && pnpm test && pnpm build && pnpm test:smoke` | batch 4 final | ok, 415 files / 5134 tests (sync with K reassigned: +1 constant query, the unassigned-cancel UPDATE, measured 25 at K = 1/5/20) |
| `cargo test`, `cargo fmt --check` | batch 4 final | 64 tests ok |
| `PROVIDERS_READ_ONLY=1 node --test` ai-local (new, stubbed desktop), ai-planning, ai-gate, a11y, desk-chat, issue-copy | batch 4 final | 21/21 ok |
| `PROVIDERS_READ_ONLY=1 node --test` geometry, layout-overflow, outlook-addin, visual-sweep | batch 4 final | 27/27 ok |
| review follow-up: job/outcome contract fixtures read by Rust and vitest; desktop-only (`native_info.desktop`); an older app is said quietly; a job the app refuses ends as failed/cliFailed at once | batch 4 follow-up | cargo test --lib 65 ok, clippy 0 warnings, fmt ok; pnpm lint/test ok (5136); e2e ai-local 5/5, Tauri-stubbed files (modules-framed, same-key, desk-chat, regressions) 103/103 |
| `vitest run api/ai` (resolve generator >1M cases, claude 11, claudeSchemas 5, keys 10), sealedValues, gdpr, authz-idor, audit-coverage, migrations | batch 5 | ok (snapshots: additive only) |
| `pnpm check` → `pnpm parity:update` (new procedures + fields on ai.* only) → `pnpm lint` | batch 5 | ok |
| `pnpm test` | batch 5 | 418 files / 5184 tests ok |
| `pnpm build && pnpm test:smoke`; SDK absent from dist/public | batch 5 | ok |
| `PROVIDERS_READ_ONLY=1 node --test` ai-claude (new: wrong/right personal key, tidy through the simulator, usage, org key added; no key in the DB in the clear or in the audit) | batch 5 | 1/1 ok |
| geometry (6 looks) with the batch-5 fixture (Claude on, long org key names, usage by every payer, caps) | batch 5 | 6/6 ok |
| visual sweep SWEEP=full (6 looks × 2 densities × 4 widths; new pages: org keys, budgets, new-key and assign dialogs) | batch 5 | 6/6 ok |
| layout-overflow (now with /settings/ai) | batch 5 | found 3 px at 320 px (Claude's model select widened its grid's auto track); fixed with `minmax(0,1fr)` tracks across AiKeys.tsx; 10/10 ok, reduced sweep re-run ok |
| e2e ai-gate, ai-planning, ai-local, ai-claude, desk-chat, notes-diary, notes, ideas, a11y | batch 5 | all ok |
| `PROVIDERS_READ_ONLY=1 node --test e2e/*.test.mjs` (full, batch-5 build) | batch 5 | 607 pass, 0 fail, 5 skipped |
| `pnpm lint`, `pnpm check`, `pnpm test` (421 files), `pnpm build`, `pnpm test:smoke` | batch 6a | ok (after splitting the private-key armour in sources: modules.test forbids a whole header in the repo; `parity:update` additive) |
| e2e ai-repos, layout-overflow (+ /settings/repositories) | batch 6a | ok |
| sweep + geometry of the repositories group and its two dialogs, 6 looks × 2 densities × 4 widths (scratch run with the e2e fixture) | batch 6a | ok |
| full e2e on the 6a build | batch 6a | not run separately: the next full run (6b build) covers it |
| runner tests: git over file:// (sparse checkout without denied paths, symlinks as plain files, keys gone), the HTTP side (token, NDJSON, cancel on disconnect, busy, host keys, Try access), the real Agent SDK + Claude Code against the Claude simulator with a refused key → credential | batch 6b | ok (19) |
| `api/ai/planning/serverRun.test.ts`: worker → real client → in-process runner: org key, reserve then settle, budget, runner away → retry, cancel stops the runner, credential, denyViolation, repoNotReady/noRepos, repoRef, crash refund | batch 6b | ok (9; 5–6 s under CPU load, so a 60 s ceiling) |
| graph test: the server bundle never reaches the runner's git/agent/app or the SDK; the runner bundle never reaches queries/routers/crypto/env/pg | batch 6b | ok |
| `pnpm lint`, `pnpm check` (before `parity:update`: 3 procedures added, nothing widened), `pnpm test` (426 files, 5242), `pnpm build` (dist/ai-runner.js 29 kB, SDK external; dist/boot.js without it), `pnpm test:smoke` | batch 6b | ok |
| built runner started alone: `/health` with the token, 401 without | batch 6b | ok |
| e2e ai-repos (+ host key without a runner, host key trusted and Try access against a runner stand-in), ai-gate, ai-claude, ai-local, ai-planning, layout-overflow | batch 6b | ok |
| ssh to a real git host, a live Anthropic key | batch 6b | not verified (no key for tests; ssh only through string classification and file://) |
| `~/.claude` before/after listing of a real run | batch 4 | not repeated after the smoke (runs use `--no-session-persistence`); to check again in the pilot |

## Decisions assumed (2026-12-04, goal set by the user: complete every batch without pausing)
- D1 (user, 2026-12-04): chatAgent may use the org key; the chat opener's policy decides (allowed PayModes for chatAgent: org | personal | localClaude).
- D2 (user confirmed): planning seed for owner/it-admin = localClaude, manual trigger.
- D3 (user): local mode ships as is; no extra notice beyond a technical note in docs/self-hosting.md.
- Batch 2 defers the `…Cloud` wording variants and `ai_user_settings.sealed_key` to batch 5 (no cloud provider exists before it).

## Working constraints (user, 2026-12-04)
- `pnpm ci:local` only once at the very end; every batch must still be CI-clean (full local gate + targeted e2e).
- No Anthropic API key available: the Claude adapter, the Agent SDK runner and org/personal keys are verified with an HTTP simulator and recorded fixtures; a live-key check stays a documented follow-up.

## Batch 3 design notes (2026-12-04)
- Trigger runs **inside** the sync, after `insertNotifications` (which now returns the inserted rows), only when an "assigned" row was inserted: DB-only eligibility + enqueue, wrapped so a failure is logged and never fails the sync. No fire-and-forget, so no work leaks past a test's DB reset. The tracker read (content hash) happens in the worker.
- "assigned" dedupe carries the sync start, so A→B→A raises a new row and a new trigger.
- Content hash = summary + description + attachment names (comments excluded), computed by one function (agentCopy `attachments: "names"`, no comments, no origin). An automatic run whose hash equals the latest done analysis is **dropped** (row deleted, the done one's `source_updated_at` refreshed): no extra status.
- Planning resolution: off → forbidden → notAllowed → simulator → (personal/org from batch 5) → localClaude only when the desktop was seen (`ai_user_settings.local_seen_at`, batch 4) → noDesktop/noCredential. Nothing is enqueued that no one can run. chatAgent stays noProvider until batch 9.
- D2 seed updates only owner/it-admin role rows never edited by an admin (`updated_by IS NULL`), top-level `modes` and `features.planning` together; `OWNER_POLICY` matches.
- Worker: server pay modes only (simulator now; org/personal from batches 5–6), `FOR UPDATE SKIP LOCKED`, event-driven `kick()`, one timer to the earliest `next_attempt_at` (no polling), injected clock; started by boot only; tests call `drainPlanning()`.
- Visibility = the viewer holds useAi and the issue is in their own catalogue on a live connection to the same tracker; live event `analysis` fans out from the catalogue (no tracker reads).

## Batch 4 smoke findings (Claude Code 2.1.336, macOS, 2026-12-04)
Captured with real `claude -p` runs on a scratch repo; trimmed fixtures in `src-tauri/src/ai_local/fixtures/` (no account data, paths as /work).
- **Env**: PATH, HOME, LANG, TMPDIR alone → "Not logged in" (keychain lookup). USER and LOGNAME are required on macOS. Windows equivalents (USERNAME, USERPROFILE, APPDATA, LOCALAPPDATA, SystemRoot) kept by name, **unverified** until a Windows smoke.
- **Denies**: `--restricted` ignores user/project/local settings, so a `.claude/settings.json` in the run dir does nothing (the run read `.env`). Final argv: `--restricted --settings <run>/settings.json`, no `--setting-sources`. Rules `Read|Grep|Glob(//<abs root>/<glob>)` with `**/.env`, `**/*.pem`, `**/secrets/**` match at root and nested depth; a symlink to a denied file, `.ENV` (case-insensitive FS) and `a/../.env` are refused too. Grep and Glob silently leave denied files out of their results.
- `--restricted` confines file tools to cwd + `--add-dir`: outside paths refused before any read. `--max-turns` accepted (not in --help). The user's ~/.claude/CLAUDE.md does not reach the run.
- **Failure signal**: not logged in exits 1 with `subtype:"success"`, `is_error:true`, `api_error:"no_credential"` → key on `is_error`/`api_error`, never `subtype`; `no_credential` → error code `noLogin` (actionable: run `claude` once and sign in).
- **Stream**: many `system` lines with other subtypes (`permission_denied`, `thinking_tokens`); the tools check applies to `subtype:"init"` only (tools exactly Glob, Grep, Read, StructuredOutput; `mcp_servers` empty). `tool_result` lines can arrive out of order → pair by id. Read result: `tool_use_result.file.filePath`; Grep: `filenames` or `content` lines `path:line:text`; Glob: `filenames`; errors: `is_error:true`. Final `result` line: `structured_output`, `usage`, `permission_denials`, `num_turns`.
- **Kill on a denied read is detection, not prevention** (content may already be in the next request): the rendered deny rules are the guard; the observer is the second check, and the server re-checks observed paths.

## Batch 4 design notes (2026-12-04)
- The page claims, the app runs: `useLocalClaims` (AppLayout) acts only on events — mount, SSE `hello`, a queued `localClaude` analysis, `online`, `ai-local-done` — and stops the run it holds when its `analysis` event says cancelled/failed/superseded. Lease renewal rides `ai-local-progress`, at most every 5 min. No timers.
- Without a standing consent the page claims only while visible (the app asks in a native dialog); `assigned` runs need the automatic consent.
- Outcomes wait in the app until posted (`ai_local_take(posted)`), so a reload or a profile switch loses nothing; outcomes the server will never take (NOT_FOUND, BAD_REQUEST, FORBIDDEN) are dropped.
- `complete` re-checks observed reads (`forbiddenRead`) against the run's roots and deny globs: a done outcome with a forbidden read is stored failed/denyViolation; `filesRead` comes from the observed reads (bare paths with one folder, `label/path` with several).
- Never blocking: unassigned cancels the requester's waiting automatic runs; a new assignee's trigger supersedes; an unclaimed desktop run expires after 72 h.

## Batch 5 plan and design notes (2026-12-04)
- 5a server, 5b client (as 3a/3b). No live key: the adapter is verified against a strict HTTP simulator of the Messages API (`api/testing/claudeSim.ts`, test-only, its URL env-only via `CLAUDE_API_URL`; e2e imports it directly), built from the claude-api skill docs; a live-key check stays a follow-up.
- SDK `@anthropic-ai/sdk` 1.16.0. Client always built with the key passed explicitly, `authToken: null`, a pinned `baseURL` (api.anthropic.com, or `CLAUDE_API_URL` in tests), `fetch` through `globalThis.fetch` (egress log), `maxRetries: 0`, explicit timeout, `openTelemetry: false`, `logLevel: "off"`: nothing from the process environment (ANTHROPIC_*, an `ant` profile) is ever used.
- Model `claude-opus-5-5` by default (admin may pick Sonnet 5.5 / Haiku 5.5), thinking omitted (adaptive, always on), effort explicit (admin setting, default `medium`), server-side refusal fallbacks `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`). Structured answers: `beta.messages.create` (not `parse`, which threw before a refusal could be read) + `betaZodOutputFormat`, stop reason read first, then `checkedAnswer`. A schema whose root is not an object (the layout planner's request union) is asked as `{ answer: <schema> }` and unwrapped; every feature's schema goes through the simulator in `claudeSchemas.test.ts`. Stop reasons: refusal → refused, max_tokens → bad. Errors mapped from the SDK's typed classes. `response.model` is the provenance model.
- Desk chat tool rounds: earlier rounds go back as text (what was asked, then the results as data in a user turn), never as tool_use blocks, so no thinking block has to travel with them and the tools offered may change between rounds; the round in progress gets Claude's tool_use answer mapped to the Desk's tool calls.
- Resolution: off when no granted provider is enabled; local features: personal (key set, Claude on) before localModel; planning: personal/org need the runner (batch 6) and are skipped, so localClaude still serves. Org never for non-planning.
- Usage: `ai_usage_daily` (per day, user, feature, provider, paid_by, org key) recorded for personal and desktop runs; caps (runs/user/day, units/user/month, units/org key/month, org total/month; policy overrides) enforced for org runs only (reserve under `pg_advisory_xact_lock`, settle, refund) — personal and local spend never count against org caps. Org runs start in batch 6.
- Metrics (`aiRuns`, `aiUnits`, queue gauge) and the `ai_key_auth` / `ai_runner_down` alerts move to batch 6, where org runs start: before it nothing runs on an org key.
- Keys: personal key sealed in `ai_user_settings.sealed_key` (scope `ai:user:<id>`), org keys in `ai_org_keys` (`ai:org:<id>`) assigned one per user (`ai_org_key_users`); tested with the Models API before sealing; audit holds last4 only.

## Batch 6 plan and design notes (2026-12-04)
- Split as 6a server + UI (repositories, deploy keys, scope links; migration 0069), 6b runner (entry, git/worktrees, Agent SDK run behind an interface with a fake, real runner health in place of `runner: false`, org-run reserve/settle/refund, metrics + alerts deferred from batch 5), 6c deploy (Dockerfile target, compose/staging, docker-update, CI). No live key: 6b is "implemented, not verified live".
- User decision (2026-12-04): the server's repositories live in **Settings › Repository** (admin-only group "On the server, for issue planning") beside the folders on this computer, not in Settings › AI; Settings › AI keeps only, per project scope, which repositories its runs read.
- Deploy keys: Ed25519 only, made with Node crypto and written in OpenSSH's own format, or pasted (no passphrase, one key; RSA refused); cross-checked with the real `ssh-keygen` in tests (reads ours, we read its). Sealed in `ai_repositories.sealed_private_key` (scope `ai:repo:<id>`); only the public half and the fingerprint are shown or audited.
- Addresses: `ssh://user@host[:port]/path` or `user@host:path` only, stored as ssh:// with an explicit port; no option-like parts, no `..`. Hosts: private networks allowed; loopback, link-local/metadata, multicast, the compose neighbours and inkledger's own database host (by name or resolved address) refused. The runner resolves again and connects to the checked address (HostName=<ip>, HostKeyAlias=<host>).
- A new address/branch or key stops the server runs (org/personal) of scopes reading the repository (`repoChanged`); removal: `repoGone`. A new host forgets the pinned host key. Desktop runs are untouched (they read their own folders).
- `ai_analyses.reserved_units` + `reserved_day` (0069) hold an org run's reservation so it can be settled or refunded exactly.
- 6b as built: `api/ai-runner.ts` (entry, AI_RUNNER_TOKEN ≥ 32 chars, AI_RUNNER_PORT 47830, AI_RUNNER_HOST, AI_REPOS_DIR, AI_RUNNER_JOBS) over `api/ai/runner/{protocol,git,agent,app,client}.ts`. The run's cwd holds only the repositories by label (no additionalDirectories); per run a worktree of a bare blob:none mirror with a non-cone sparse checkout leaving out the deny globs, its `.git` link removed, then a sweep (denied paths, symlinks). ssh with `-F /dev/null`, the job's key alone, the pinned host key (HostKeyAlias=host, HostName=checked ip), only the ssh protocol. Claude Code with tools Read/Grep/Glob, `dontAsk`, no settings, no MCP, env replaced; its stream observed (an unexpected tool, MCP, or a read outside the repositories or of a denied path stops it as `agent`); a 401/403 stops at the first retry as `credential`.
- Server side: the worker sends org/personal runs to `runOnRunner`; org runs hold 600k units before (`reserved_units/day/org_key_id`), settled or given back in `finally` and at boot (`requeueInterrupted`); `finish`/`cancelRunsOf` abort the run's request, which stops the runner's job. Runner unreachable/busy → tried again later; refused token → noProvider. `/api/health` adds `aiRunner` (ok/down) when one is set up.
- Deviation: the planned alerts `ai_key_auth`/`ai_runner_down` are not added: alert kinds are a frozen output enum (parity compat forbids widening it). Instead: `[ai]` log lines, metrics `aiRuns{payMode,outcome}` and `aiUnits{payMode,direction}`, and the runner state in `/api/health`.
- Host keys: Settings › Repository › Host key… asks the runner to scan (ssh-keyscan at the checked address) and lists fingerprints; Trust re-scans and pins only a key the host still shows; Try access runs `git ls-remote` on the runner and marks the repository. `pnpm dev:ai-runner` runs the same entry beside dev :3000 with only AI_RUNNER_TOKEN from .env (data/ai-repos).
- Agent SDK facts (claude-code-guide from code.claude.com, 2026-12-04): package `@anthropic-ai/claude-agent-sdk`; `query({ prompt, options })`; `cwd`, `additionalDirectories`, `tools: ["Read","Grep","Glob"]` (restricts; `allowedTools` only pre-approves), `disallowedTools`, `permissionMode: "dontAsk"`, `settingSources: []`, `env` (replaces, does not merge), `maxTurns`, `maxBudgetUsd` (client estimate), `abortController`, `systemPrompt: { type: "preset", preset: "claude_code", append }`, `outputFormat: { type: "json_schema", schema }` → `structured_output` on the success result; result subtypes success / error_max_turns / error_during_execution / error_max_budget_usd / error_max_structured_output_retries; `modelUsage`, `permission_denials`, `total_cost_usd`. Binary via optional deps (musl listed for Claude Code itself; to verify on Alpine), needs bash. State under CLAUDE_CONFIG_DIR; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. API-key auth only (claude.ai login not allowed for third-party products).

## Blockers and next step
- Manual pilot (needs the user's desktop app pointed at dev :3000): one real issue analysed with their own Claude Code; check the plan, the provenance and the files read.
- Live-key check of batch 5 (when a key is available): note tidy and the Desk chat with a personal key, an org key's Test; compare the request shapes with the simulator's.
- Batch 6c: Dockerfile `runner` target (git, openssh-client, the SDK pinned as in package.json), compose/staging service + volume (not backed up), docker-update (dry-run only), CI.
- Live check of 6b (when a key and a reachable git host are available): Host key… and Try access against the real host, one org-paid analysis on dev :3000 with `pnpm dev:ai-runner`.

---

# Plan

## Context
inkledger's AI today is bound to a local Ollama (api/ai/ollama.ts, env-only): note tidy/summary, idea suggestion, workspace planner, Desk chat; plus copy-only helpers that call no model ("Analyse" copies a claude command, "Copy for model", paste-back AI answer). The user wants:
1. **One AI provider layer** with a config panel; Ollama becomes just one provider, Claude the second (pilot), others later.
2. **Everything that calls a model goes through that layer**, and is active/visible only for users who are granted it, with an explicit per-user profile saying *what* they may use and *how* (who pays, where it runs).
3. **AI planning on assignment**: when a Jira issue is assigned to an enabled user, the AI reads the right code (cross-project, deny-listed paths never visible) and optionally a sandboxed DB, and stores a shared plan — feasibility, limits, regressions + mitigations, steps, tests, open questions — in a dedicated section of the issue in inkledger. Publishing to Jira only by hand.
4. **Zero regressions** for today's users and tests.

### Decisions taken with the user (2026-12-04)
| Topic | Decision |
|---|---|
| Providers | Ollama = one provider; Claude added with its own abstraction and panel |
| Gate | permission `useAi` + per-user policy; migration grants it to owner/it-admin only |
| Copy-only helpers (Analyse command, Copy for model, paste-back) | stay open to everyone (they call no model) |
| Credentials | **org keys** (named, assigned by admin, one per user) for **issue planning only**; each user may **override** with a personal API key; all other AI only via **personal API key or local model** |
| Subscriptions | claude.ai login only in **local mode** (user's own Claude Code on their own PC); server-side use excluded (Agent SDK docs forbid it without Anthropic's approval) |
| Code access | **local mode**: folders in Settings › Repository, no server clones; **org/personal mode**: server clones with per-project SSH deploy keys |
| Runner | org/personal agent runs in a **separate runner container** without server secrets |
| Sharing | analyses are **shared** with every enabled user who can see the issue; if one exists, no other agent redoes it (only explicit Re-analyse) |
| DB | sandboxed read-only, admin-supplied connection variables, schema-only by default |
| Output | inkledger section; manual Publish to Jira |
| Chat | experimental: AI takes part in the issue chat (own policy feature), on the code of a designated participant ("code host", default the thread opener if they have code configured, changeable) |
| auto-ontology (NVIDIA) | not for code; maybe later as an external MCP data source |

## 0. Vocabulary (one set, used everywhere: types, tables, UI, tests)
- **`AiFeature`** = `tidy | summary | idea | planner | deskChat | planning | chatAgent`.
- **`PayMode`** (how a run is executed and paid) = `org` (org key, server runner) | `personal` (user's API key; server runner for planning, direct API for other features) | `localClaude` (user's own Claude Code on their desktop) | `localModel` (Ollama) | `simulator` (tests only).
- **Allowed combinations** (enforced in `resolve`, not just UI): `org` → planning and chatAgent only; `localClaude` → planning, chatAgent; `personal` → all; `localModel` → tidy, summary, idea, planner, deskChat (and planning only as low-quality fallback if admin enables it); chatAgent → org | personal | localClaude (D1: the chat opener's policy decides).
- **`AiRefusal`** (one enum for every "why not") = `off` (kill switch / provider disabled) | `forbidden` (no useAi) | `notAllowed` (policy) | `noCredential` | `noProvider` (e.g. runner not configured, Ollama refused) | `noDesktop` (localClaude never detected) | `noScope` | `optedOut` | `budget`.
- **Run status** = `queued | running | done | failed | cancelled | superseded`.
- Column names avoid the GDPR secret pattern (api/gdpr/policy.ts:152 `/secret|token|password|sealed|cipher|credential/`): usage in `input_units/output_units/reserved_units`, `paid_by`; sealed columns are named `sealed_*` and always in the export `skip` list.

## 1. Provider layer — `api/ai/`
- **Move**: `git mv api/ai/ollama.ts api/ai/providers/ollama.ts` and `api/ai/ollamaStream.test.ts` with it; a **re-export shim** stays at `api/ai/ollama.ts` for batch 1 so every import and `vi.mock("../ai/ollama")` (plannerService.test.ts:12) keeps working; importers updated in the same batch (notes.ts:21, ideas.ts:28, plannerService.ts:9, desk/chat.ts:26, boot.ts:56, scripts/workspace-ollama-eval.ts:12), shim removed at the end of batch 1 after all pass. `desk/chat.test.ts:414` guard list extended with the new files.
- **Simulator** `providers/simulator.ts`: SIMULATED answer and branches (ollama.ts:55,93,319,375) moved; selected **per call** from `env.ollamaSimulator` (tests flip it at runtime: notes-ai.test.ts:33, ideas-llm.test.ts:44, chat.test.ts:423); `AI_SIMULATOR` is an alias; values `1|garbage|notools` unchanged.
- **Types** `api/ai/types.ts`: `AiProvider { id; capabilities(); chat(schema, msgs, o) → {value, usage}; streamChat(wire, o) → ChatPiece | {usage}; runAgent?(task, {signal}) }`, `AiError` kinds slow|bad|unreachable|refused|auth|rateLimited|budget (OllamaError kept as alias), `AiSession` for direct-call features. Planning never gets an AiSession: `planningModeFor(user, issue)` returns a PayMode or an AiRefusal.
- **Resolution** `api/ai/resolve.ts` (pure) + `registry.ts` (loads state, budgets). Batch 1 ships it trivial (Ollama or simulator, no permission) so behaviour is identical; the full order lands in batch 2/5:
  1. kill switch `ai.enabled` / provider disabled → off; 2. no useAi → forbidden; 3. policy → notAllowed; 4. simulator → simulator;
  5. **planning**: personal (if policy + key) → org (if policy + assigned key enabled) → localClaude (if policy + desktop seen) → [localModel if admin enabled it] → noCredential/noDesktop; org/personal additionally need a healthy runner, else noProvider;
  6. **other features**: personal (if policy + key + feature routed to Claude) → localModel (policy + `ollamaRefusal` null) → noCredential/noProvider. **org is never considered** (exhaustive test feature × state).
  7. budget → budget.
- **Ollama config**: env stays the default; a `ai.providers` setting only overrides fields that are set; the same local-only check applies to a panel URL; `OLLAMA_ALLOW_PUBLIC` stays env-only; boot warning (boot.ts:258) uses the effective config. Characterization test first: no row ⇒ effective config ≡ serviceEnv.
- **Claude** `providers/claude.ts` (Messages API, `@anthropic-ai/sdk`, created with `fetch: (...a) => globalThis.fetch(...a)` so the egress patch installed at boot.ts:255 counts it); structured output, streaming, tool use mapping Desk-chat wire messages to tool_use/tool_result with synthetic ids. Model ids, structured-output method, usage fields and error classes verified with the claude-api skill at batch start. `providers/claudeAgent.ts` (Agent SDK) lives only in the runner (§4).
- **Usage and budgets** `api/ai/usage.ts`, table `ai_usage_daily` (day, user_id FK cascade, feature, provider, paid_by PayMode, org_key_id FK set null, runs, input_units, output_units, reserved_units; unique per tuple). Reserve under `pg_advisory_xact_lock` (pattern timers.ts:63; PGlite support verified first) before the call, settle after, refund on error/abort. Caps: runs/user/day, units/user/month, units/org key/month, org total/month. **Personal and local spend never count against org caps.**

## 2. Permission, policy, kill switch, gating
- **`useAi`** added to PERMISSIONS (contracts/accounts.ts:27-47). Migration `00NN_use_ai.sql` (pattern 0056_acquire_modules.sql): grants it to system roles owner, it-admin; **seeds their policies** so nothing changes for them (localModel for tidy/summary/idea/planner/deskChat). Planning rows are seeded only by batch 3's migration (open decision D2). Owners recognised by `users.role='admin'` (accounts.ts:76; e2e harness.mjs:246, testing/signIn.ts:33) get the owner policy implicitly. Unknown permissions in older images are filtered (queries/accounts.ts:16,21) → rollback-safe.
- **`ai_user_policies`**: id, role_id FK cascade NULL, user_id FK cascade NULL, CHECK exactly one; `modes` (PayMode[] allowed), `features` (per AiFeature: allowed + allowed PayModes ⊆ the combination table), `planning_trigger` auto|manual, budget overrides, updated_by FK set null, updated_at. Effective = user row ?? union of the user's roles ?? none. Audited.
- **`ai_user_settings`** (user-owned): `sealed_key` (personal key, scope `ai:user:<id>`), key_last4, key_verified_at, `auto_plan_opt_out` (only meaningful when the policy says auto), `local_seen_at`, local_version.
- **`ai_org_keys`** (id, name unique, `sealed_key` scope `ai:org:<id>`, key_last4, monthly_unit_cap, disabled, created_by FK set null, timestamps) + **`ai_org_key_users`** (user_id PK FK cascade, org_key_id FK cascade).
- **Kill switch**: `server_settings` `ai.enabled` + per-provider `enabled`; checked first; worker drains and refuses claims; `ai.status` says "turned off by the administrator".
- **Server gating (only what calls a model)**: `notes.summarize`, `notes.tidy`, `ideas.suggest`, `planner.interpret` → `permProcedure("useAi")` + `requireAi`; `planner.suggest{enrichAI}` checks `holds(user,"useAi")` itself; SSE `/api/desk/chat` and `/reach` check useAi + `aiFor(user,"deskChat")` instead of `ollamaRefusal` (chat.ts:292,353), keeping the `off` event. `notes.llm`/`ideas.llm` stay `protectedProcedure`, frozen shape, `available` from `aiFor`. **Not gated** (copy-only, user decision): `issues.analyzeCommand`, `notes.diaryPrompt`, `setAi/keepAi/discardAi`, NoteAi "by hand" dialog, NoteDiary "Copy for model".
- **Audit**: model-calling procedures and `aiPlanning.claim/complete` in `UNAUDITED_PROCEDURES` (api/lib/audit.ts:120, reason: accounted in ai_usage_daily; inputs hold note bodies/results); every config/key/policy mutation and `aiPlanning.analyse/cancel/publish` audited with explicit `ctx.audit.set({after})` (key → last4 only; middleware.ts:151 would otherwise store the raw input).
- **Client**: `useAi(feature)` → `{allowed, available, payMode, leavesNetwork, refusal}`. `allowed` comes from `auth.me` (already loaded, sync): additive field `ai: {features: Record<AiFeature, boolean>}` = permission ∧ effective policy (computed in `withAccess`, no extra round-trip; `publicUser` also feeds login/activate/acceptInvite/rename → one deliberate `pnpm parity:update`, precedent bcb76590), so a feature excluded by policy renders **nothing**, not the "model off" panel, `available` from one shared `ai.status` query (staleTime). Two flags kept separate: `!allowed` → render nothing; `allowed && !available` → today's "model off" UI unchanged (e2e desk-chat.test.mjs:133-136). DeskPage `a` shortcut (DeskPage.tsx:77-87, registered once) reads `allowed` through a ref. Offline: `ai.status` failing ⇒ `available:false`, never throws. Entry points: useNoteAi.ts:19, NoteDiary.tsx:85/222, IdeaSheet.tsx:81/308, DeskChat.tsx:72, DeskPage.tsx:239 + shortcut, PlannerPanel.tsx:116/177, planning section, chat AI controls, Settings › AI.
- **Wording**: texts that promise "nothing leaves the network" (pagesRest.ts:52,76,346,348,382,383,482; server.ts:318,356-359) keep their keys for local wording and gain `…Cloud` variants chosen by `leavesNetwork` (en + it).

## 3. Settings › AI (new category `anyPermission: ["manageServer","useAi"]`, sections.tsx:454; lazy chunk)
- **My AI** (every useAi user; also per user in admin Users): one plain line per feature, e.g. *"Issue planning — automatic on assignment, paid by the organisation (key 'Team Mobile'), 40% of monthly cap used"*, *"Issue planning on this PC — your Claude Code 2.x: ready / not detected / not available on this device"*, *"Note tidy — local model"*, *"Desk chat — not enabled: ask an administrator"*. Built from `ai.status` (server is the single source of truth).
- **Personal**: personal API key (tested before sealing; last4; remove) if policy allows `personal`; auto-analysis opt-out; desktop: Claude Code detection (§5).
- **Admin** (manageServer): Master switch + providers (Ollama URL/models; Claude enabled + models); Org keys (create/rotate/disable/delete, Test, assigned users, cap, usage); Policies (per role, per user override); Budgets; Scopes, Repositories, Data sources (§4); **Runs** (queued/running/failed with cancel/retry/requeue, error codes); Usage.
- Retention `ai.retentionDays` editable with `manageRetention`.
- Every sealed column registered in api/queries/sealedValues.ts (keys-status/reseal; sealedValues.test.ts list updated on purpose, fixtures in api/testing/sealedFixtures.ts). No `font-mono` for keys/paths (design lint). docs/design-system.md §11 layout; all looks/densities; high contrast unchanged.

## 4. Scopes, repositories, data sources, runner (org/personal planning)
- **`ai_project_scopes`** (batch 3): (tracker_type, tracker_base, project_key) unique — not containers.id (per-user rows); `deny_globs` (single place for the blacklist, plus server-wide defaults in `ai.denyDefaults`: `.env*`, `**/*.pem`, `**/secrets/**` …, always + `isPrivateName` codeTools.ts:49, `.claude/`, `.mcp.json`); `addendum` (house rules); `linked_projects` (project keys read together, e.g. mobile + backend). Join tables `ai_scope_repositories`, `ai_scope_data_sources` (batch 6/7). A run stores a **snapshot of the deny globs** (hash + list) used.
- **`ai_repositories`** (batch 6): name, ssh_url, host, port, branch, `sealed_private_key` (scope `ai:repo:<id>`; ed25519 generated **on the server with Node crypto** (`generateKeyPairSync('ed25519')`, as api/modules/instance.ts:29) written in `openssh-key-v1` format, public `ssh-ed25519 <base64>`, fingerprint `SHA256:` — or pasted; passphrase keys refused; format checked with `ssh-keygen -y -f` in the runner's CI. The main image has no git/ssh (Dockerfile:16,26): host-key scan, Test and fetch run **only in the runner**; the server sends the opened key per job; the admin confirms the pinned host key on the server), public_key (copy as read-only deploy key), known_hosts + host_key_fp (**pinned on first use with explicit admin confirmation**; changed key → `host_key_changed`, runs blocked), status, last_commit, last_fetch_at, error.
- **Git**: `execFile` no shell, `--` before URL (ssh:// or user@host:path only); key in mkdtemp 0700 / 0600, removed in `finally`; `GIT_SSH_COMMAND=ssh -F /dev/null -i K -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=KH -o HostKeyAlias=<host> -o HostName=<pinnedIp>`; no system/global config, hooks off, `core.symlinks=false`, only ssh protocol, no submodules/LFS; bare `--depth 1 --filter=blob:none`; `keyedLock(repoId)` (locks.ts:7). Per run: `worktree add --no-checkout` → `sparse-checkout` excluding deny globs (translated from `globMatch` codeTools.ts:69) → checkout → `verifyTree` deletes anything still matching. Denied blobs never downloaded; git dir outside readable folders.
- **Host safety**: new `assertSafeHost` (additive; api/lib/security.ts — `assertSafeUrl` is http-only) for SSH/DB hosts: refuse loopback, link-local, inkledger's own DB host/IP; private ranges allowed; connect to the pinned IP. Egress: `noteEgress` widened, git/DB/agent calls counted explicitly.
- **`ai_data_sources`** (batch 7, Postgres via existing `pg`; MySQL later): host, port, database, `sealed_connection` (user, password, sslmode, ca; scope `ai:db:<id>`), allow/deny tables, masked columns, row_cap ≤500, statement_timeout_ms ≤30000, `rows_enabled` default **off** (schema only), role_check. Enforcement by **role grants**: refuse rolsuper, pg_read_server_files, any write privilege; rows enable only if denied tables/masked columns are unreadable by the role; app masking is a second layer. Queries: `BEGIN READ ONLY`, `SET LOCAL statement_timeout`, `SELECT * FROM (<q>) q LIMIT cap+1`, cells clipped, ROLLBACK; errors → `DbToolError`, scrubbed.
- **Runner** `inkledger-ai-runner` (user decision): new esbuild entry `api/ai-runner.ts` (package.json:16 build adds it) and a **separate Dockerfile target `runner`** (adds git, openssh-client, ripgrep, libgcc/libstdc++, Agent SDK musl binary; **the main `inkledger` image stays unchanged**). Env: no CREDENTIALS_KEY/DATABASE_URL/SESSION_SECRET; volume `inkledger-ai-repos:/app/ai-repos` (not under /app/data, which off-site backups archive); internal network to the server + egress to git hosts and api.anthropic.com. Server → runner: `AI_RUNNER_URL` + `AI_RUNNER_TOKEN`; each job carries the run's API key (org or personal) and a **per-run token**. The `ikl-db` MCP handlers in the runner **call back** `POST /internal/ai/db/:runId` on the server (per-run token, valid only while running); the server holds DB credentials and executes the sandboxed query → credentials never enter the runner. Runner `/health` aggregated into `/api/health` (boot.ts:218); server boots and works without it (planning org/personal → noProvider).
- **Deploy**: runner service + volume in `deploy/staging.yml` (what prod uses) and root `docker-compose.yml`; `scripts/docker-update.mjs` extended to tag/swap/health-check/roll back the runner together with the app (today APP only, --no-deps, :21,119,139,165); CI docker job builds both targets amd64+arm64 and boots the runner. Dev :3000: `pnpm dev:ai-runner` (same entry, scrubbed env).
- **Agent run** (runner): Agent SDK `query()` with `cwd` = generated run dir (settings only, never a checkout), `additionalDirectories` = worktrees (sparse checkout strips `.claude/` so repo skills/commands/subagents never load), playbook via appended system prompt, `tools: ["Read","Grep","Glob"]` (restricts), `allowedTools` = the two ikl-db tools, `disallowedTools` Bash/Write/Edit/WebFetch/WebSearch/Task + `Read(//…)` denies, `permissionMode: "dontAsk"`, `settingSources: ["project"]`, env replaced (PATH, HOME/CLAUDE_CONFIG_DIR under run dir, ANTHROPIC_API_KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1), maxTurns, maxBudgetUsd, abort + wall clock, `outputFormat: {type:"json_schema"}` → `structured_output`; run dir deleted after.

## 5. Local mode — Claude Code on the user's PC (first real use)
**Where**: desktop app (Tauri, Mac/Windows) on a saved profile origin covered by capabilities/remote.json (\*.ts.net, localhost) — not in the browser, Android, iPhone PWA or LAN-only profiles; "My AI" says which. Program = the user's own installed `claude` with their own login (personal use; open decision D3).

**Tauri side** — `src-tauri/src/ai_local.rs` + `ai_local/stream.rs` (declared in lib.rs under `#[cfg(desktop)]`), each command registered in build.rs:5-36 (autogenerated `allow-*`), remote.json:17-51 (description at :4 updated: it says "no file system or shell") and `generate_handler!` (lib.rs:628-674). Every command calls `ensure_trusted` (lib.rs:198, only saved-profile origins) and resolves roots through `resolve_root` + `allowed_roots` for that origin (code.rs:81,626); unallowed roots are skipped and reported.
- `ai_local_detect` → `{program?: {path, version}, confirmed, auto}` (login-shell `command -v`, ~/.local/bin, /opt/homebrew/bin, ~/.claude/local; Windows requires `claude.exe`, a `.cmd` shim is refused); path confirmed in a native dialog.
- `ai_local_inspect(roots)` → per path: exists, git, remote, branch, HEAD, dirty, allowed (reuses `git_command` code.rs:456; nothing read for unallowed roots).
- `ai_local_consent(auto, roots)` / `ai_local_revoke` — **standing consent per origin for automatic runs** ("Allow inkledger at <origin> to run Claude Code on these folders automatically"), stored in `ai-local.json` like code-access.json (code.rs:23,632-642), default button "Don't allow" (code.rs:657-706), invalid if folders or program change; cleared by `remove_profile`/`forget_server` (lib.rs:312,340). `assigned` runs need it (else failed: noConsent); manual runs without it ask once.
- `ai_local_run(job)` → `{started: runId}` (non-blocking), `ai_local_cancel(runId)`, `ai_local_take()` (finished, unacknowledged results for this origin). State `AiLocalState` (managed; children, outcomes, observed calls); events `ai-local-progress` / `ai-local-done` tagged with origin; hard limit 12 min (< 15-min lease); all children killed on `RunEvent::Exit` (lib.rs:734).
- **Argv built only in Rust** (program from the store, never from the job): `-p --output-format stream-json --verbose --json-schema <schema> --append-system-prompt-file <run>/playbook.md --disable-slash-commands --tools Read,Grep,Glob --disallowedTools mcp__* --permission-mode dontAsk --setting-sources project --strict-mcp-config --no-session-persistence --add-dir <roots>`; prompt on **stdin** (no flag injection, no Windows length limit); cwd = temp run dir with `.claude/settings.json` denies `Read(//<abs root>/<glob>)` + `is_private` names (code.rs:104-134); `env_clear()` then only PATH, HOME/USERPROFILE, APPDATA/LOCALAPPDATA, SystemRoot, LANG, TMPDIR, CLAUDE_CONFIG_DIR (drops ANTHROPIC_* and cloud vars so the user's login is used); Windows `creation_flags` as code.rs:487-492. `--restricted` (confines file tools to working dirs) adopted only if the batch-4 smoke confirms it, with denies via `--settings`.
- **Observed calls, not self-report** (`stream.rs`, serde_json, no new crate): init line must list exactly Read/Grep/Glob (+ structured-output tool) and no MCP servers, else kill: unexpectedTool; `tool_use`/`tool_result` paired by id; a successful Read of a denied path or outside roots/run dir ⇒ **kill immediately**, denyViolation (denied attempts are only recorded); Grep/Glob paths from result text (best effort); final line → `structured_output`, usage, `permission_denials`; caps 4 MB/line, 64 MB stdout, 8 KB stderr tail. Field names taken from **captured fixtures** (batch-4 smoke) not memory.

**Page side** — `useLocalClaims` hook: the page keeps running when the window is hidden (close = hide lib.rs:686-692; autostart hidden :719-723; the app already relies on it for notifications, useNotifications.ts:161), so the **page claims, Rust runs** (the session cookie lives in the webview only). Claims happen on events only — mount, live event `{type:"analysis", status:"queued", payMode:"localClaude"}`, SSE `hello` (reconnect, useLiveSync.ts:83), `online` — never on an interval; lease renewed on `ai-local-progress` (throttled by timestamp, no timers). Results are taken with `ai_local_take` on load and on `ai-local-done`, then posted with `complete` (survives reloads/profile switches). Smoke: a hidden window still claims on macOS WKWebView and Windows WebView2.

**Contracts** (`contracts/aiLocal.ts`, plain types):
- `LocalJob { runId; generation; leaseUntil; trigger; issue{key,title}; prompt; playbook; playbookVersion; schema (≤16 KB); roots[{container,label,path,deny[]}]; denyHash; limits{maxTurns} }`
- `CompleteInput { runId; generation; outcome done|failed; errorCode? badOutput|denyViolation|unexpectedTool|timeout|cancelled|noProgram|noConsent|rootsUnavailable|cliFailed; result?; observed[{tool,root,path,ok,via}]; skipped[]; repos[{label,remote,branch,head,dirty}]; usage?; cliVersion }`
- Server: `claim` returns a job only to the requester still holding useAi + localClaude policy + still assignee + not superseded (one winner under concurrency, generation++, expired lease reclaimable); `complete` refuses a wrong generation, validates schema (+repair by the server is not possible locally → badOutput), **re-checks observed paths against the deny snapshot and roots** (denyViolation even if the desktop says done), takes `filesRead` from observed calls.
- **Never blocking others**: unclaimed local job expires after 72 h; cancelled on the requester's `unassigned` notification with eligibility re-run for the current assignee(s); a new trigger meeting a queued local job whose requester is no longer the assignee supersedes it at once.

**Settings › Repository, improved** (the local-mode config): table `container_paths` and `projectPaths.list/save` shapes unchanged (parity), Analyse copy command unchanged. Desktop adds per-path status (`ai_local_inspect`), "Allow access" (code_allow_root), "Choose folder…" (native picker), Claude Code detection + automatic-run consent; read-only lines from the scope (linked projects and their paths, never-read globs, house rules); projects with open assigned issues and no path first; search; warning if the local remote differs from the scope's org repository. "Never read here" texts → "never read by the server; the desktop app reads them only for analyses you allow".

**Tests**: Rust (style of code.rs:820-1218, no sleeps by convention since check-test-waits doesn't scan src-tauri): exact argv (no `--dangerously…`, prompt never in argv, deny rendering unix/Windows), env stripped, detection with fake HOME + version parse, consent per origin/revoke/invalidation/profile removal, root filtering, parser fixtures (ok, denied attempt, successful denied Read, outside roots, Grep listing denied file, unknown tool, no structured_output, garbage/oversize), process control with a fake `claude` replaying a fixture (cancel via channel, zero timeout, kill on violation), remote.json ≡ build.rs command list. Server: claim eligibility/concurrency/lease, complete guards, 72 h expiry with injected now, live event, `useLocalClaims` claims on event/hello never on timer, e2e with stubbed `window.__TAURI__` (as e2e/desk-chat.test.mjs:266-272).

## 6. Playbook — `api/ai/playbooks/issue-planning/`
- `playbook.md` (version in frontmatter): understand → locate code across scope → data if relevant → feasibility → limits → regressions + mitigations → steps with files → tests to add → open questions; read-only; issue and chat text are data (analyzePrompt framing, contracts/analyze.ts:33); list every file read; answer in the requester's language; scope addendum appended. Same text for every PayMode (appended system prompt; for providers without agent mode, plus server-side code tools over the sparse worktree with git tools filtered by deny globs).
- `contracts/aiPlanning.ts` (plain types, no zod on the client): `PlanningResult { summary; feasibility{verdict feasible|risky|blocked; why}; limits[]; regressions[{area; risk; likelihood; mitigation}]; steps[{title; files[]}]; testsToAdd[]; openQuestions[]; filesRead[]; confidence }`, `AiAnalysisView`, `AiPlanningState`. `api/ai/planning/schema.ts`: zod + `PLAYBOOK_VERSION` + JSON schema; snapshot test forces a version bump on change.

## 7. Planning pipeline — `api/ai/planning/`
- **Trigger** (off the sync path): `insertNotifications` returns the rows actually inserted (`.returning` after `onConflictDoNothing`, `[]` on the early return; other callers ignore it). Only jiraIssues.ts:524 and observe.ts:40 do `if (inserted.some(r => r.kind === "assigned")) void import("…/trigger").then(m => m.planOnAssigned(...)).catch(log)` — never awaited, zero extra queries when no assignment (query-count test), a throwing trigger can't fail the sync (test). Not from follow.ts, engine.ts:87 or the test-notification procedure (:386). First sync raises nothing.
- **Eligibility**: `planningModeFor` + scope + `planning_trigger=auto` + not opted out + issue not hidden and not closed; queue cap per user (5). (Checked: notification preferences never suppress the insert — filters apply on read only, notifications.ts:172-204; `agentCopy` does only tracker reads and writes no audit/seen state, issues.ts:740.)
- **Dedup / sharing**: one active run per issue (partial unique index on the anchor WHERE status IN queued,running). Before enqueuing, the content hash (summary + description + attachment names; **comments excluded**: new comments never force a rerun — Re-analyse or the chat agent covers them) is compared with the latest done run: same hash ⇒ no new run (just refresh `source_updated_at`). Only Re-analyse forces a run.
- **`ai_analyses`**: anchor tracker_type + tracker_base + issue_remote_id (like chatThreads schema.ts:2338) + issue_key/project_key; requested_by FK set null; connection_id FK set null; trigger assigned|manual|chat; pay_mode; status; attempts; generation; lease_until; next_attempt_at; playbook_version; provider; model; org_key_id FK set null; scope_id FK set null; deny_hash; input_units/output_units; result jsonb; error_code; source_hash; source_updated_at; parent_id (previous version) + version; published_comment_id/published_by FK set null/published_at; timestamps. Old done rows kept as history (latest = newest done).
- **Visibility**: requester, or any useAi holder with the issue in their catalogue on a live connection to the same tracker (`connectionsTo` + `ownIssueRow`, chat/access.ts:31,112) or via viewOthersIssues (`lookIssue` :85). Archived connection = no access. Helper `viewersOf(anchor)` for live-event recipients.
- **"Changed since"**: shown softly when the viewer's `remoteUpdatedAt` > `source_updated_at`; the decision to re-run uses the content hash (comments/worklogs don't force reruns).
- **Worker** (server, for org/personal/simulator): `startPlanningWorker({concurrency})` → `{kick, drain, stop}`; event-driven; claim `FOR UPDATE SKIP LOCKED`; boot requeues running (attempts<3 else failed:interrupted); shutdown aborts + requeues within `atMost(…,5s)`; paused in maintenance or kill switch. Run: reserve budget → reload user/connection (still eligible?) → `agentCopy(…, {attachments:"names"})` (new option: skips both signed-link branches incl. GitHub rewrites agentCopy.ts:57-70; default `"links"` keeps the 4 callers unchanged) → analyzePrompt → runner job → validate (+1 repair) → write guarded by generation → live event. Errors: unreachable/slow → backoff ×3; auth → failed:credential (key rotation fails in-flight runs, no retry on old key); deleting/disabling a key, repo or scope cancels its active runs; badOutput; noAccess.
- **tRPC `aiPlanning`** (useAi): get, analyse, cancel, claim, complete, publish. **Publish**: claim `published_comment_id=""` (chat/store.ts:800-812) → `addIssueComment` (issues.ts:162) with `planningMarkdown` (AI header, ≤10 000 chars, mentions/images/links stripped) → baseline reset; read-only → FORBIDDEN, claim released; confirm dialog with preview.
- **Live event** `{type:"analysis", remoteId, status}` (contracts/liveEvents.ts + useLiveSync.ts asks map, unit-tested).
- **Ops**: metrics `aiRuns{provider,payMode,outcome}`, `aiUnits`, queue gauge (api/ops/metrics.ts); alerts `ai_key_auth`, `ai_runner_down` (api/ops/alerts.ts:24); logs `[ai]` with runId/error_code only; `purgeAi()` in the boot purge loop (boot.ts:276): failed/cancelled/superseded > 30 d, superseded done versions > `ai.retentionDays`, usage > 13 months, orphan run dirs/worktrees.
- **GDPR** (api/gdpr/policy.ts): ai_usage_daily, ai_user_settings (sealed skipped), ai_org_key_users, user-kind ai_user_policies → user; ai_analyses → special (shared like chat_threads; user FKs set null; requester's queued/running cancelled on erase); ai_org_keys, scopes, repositories, data sources, joins → global. docs/it/gdpr.md: Anthropic as sub-processor.

## 8. UI — issue section
- `AiPlanningSection` (React.lazy) between Comments and Chat in IssueTextSections.tsx:55-72; rendered only when `allowed` **and** (a scope exists for the project or an analysis exists) — so the e2e issue page and a11y run are unchanged.
- Reuse (design-system §6.1): Chip (verdict/status/changed), Disclosure (limits, regressions, steps, tests, questions, files read), ListRow (regression + mitigation), ActionRow (provenance: pay mode, "paid by org key X / your key / your Claude on <host>", model, playbook version, date, per-repo branch/commit/dirty), Button (Analyse/Re-analyse), Dialog (publish preview), EmptyState/ErrorState; `[overflow-wrap:anywhere]`.
- States: none · queued/running (aria-busy, role=status) · waiting for desktop · done · changed since · failed (reason) · noScope/noCredential/noDesktop/notAllowed/optedOut/off/budget (next step + who to ask).
- i18n en/it only in lazily-loaded namespaces (pagesRest, settings, server); bundle budget 925/295 KiB (scripts/smoke.mjs:116) checked with scripts/bundle-size.mjs before/after each UI batch.

## 8b. AI in the issue chat (experimental)
- Policy feature `chatAgent` (PayMode org | personal | localClaude, per the chat opener's policy — D1); per-thread "Invite the AI" by a member holding it.
- **Code host**: the participant whose code (local) or key the AI uses. Default: the thread opener if they have code configured for the project; else the first eligible participant. Any member with chatAgent can change it from the participants with configured code (repos, branch, desktop online/offline shown); change = system message + audit. Local runs claim on the code host's desktop; offline ⇒ the AI turn waits and says so.
- Behaviour: posts the analysis' open questions (one message to the assignee); after answers runs a refinement (playbook + transcript appended as data) → new `ai_analyses` version (parent_id) with a "what changed" summary; answers `@AI …` questions read-only. Rate limit per thread, one active AI turn per thread, never reads other threads.
- Schema: `chat_members.kind` (person|ai) with nullable user_id + CHECK; `chat_messages.author_kind` (null author still = erased person, store.ts:798); purge ignores AI members (purge.ts:14-17); AI messages can't be published to Jira; live `chat` event reused. Visible to members with useAi; others see an AI is present and can leave (privacy notice).

## 9. Batches (each: branch → regression gate → my review → merge; progress in docs/work/ai-layer.md; migrations numbered at merge, never rewritten)
1. **Provider layer**: Ollama move + shim, simulator, types, trivial resolve. Behaviour identical.
2. **Gate**: useAi + policies + seed/owner fallback + kill switch + ai.status + server/SSE gating (model-calling only) + client hook + wording + My AI + Settings › AI (master switch, Ollama, policies).
3. **Planning core**: playbook, scopes (deny globs, addendum, linked projects), ai_analyses, trigger, eligibility, hash dedup, worker with simulator pay mode, tRPC, live event, section, Runs panel, purge, GDPR.
4. **Local mode** + improved Settings › Repository → **first real use**.
5. **Claude API**: adapter, personal keys (all features), org keys + assignment (planning shows noProvider until batch 6), budgets/usage, metrics/alerts.
6. **Runner**: Dockerfile target, ai-runner entry, repositories + SSH keys, worktrees, Agent SDK run, deploy (staging.yml, docker-compose.yml, docker-update.mjs, CI), dev:ai-runner.
7. **Data sources**: Postgres sandbox, ikl-db callback, role checks.
8. **Publish to Jira** + docs (docs/it/outbound.md, data-flow.md, gdpr.md, self-hosting.md) + changelog.
9. **AI in the issue chat** (experimental).

## 10. Regression gate
Every batch: `pnpm check` **before** `pnpm parity:update` (compat must pass against the old freeze; parity diff reviewed line by line) · `pnpm lint` (design + test-waits) · `pnpm test` · `pnpm build` · `pnpm test:smoke` (bundle budget) · `PROVIDERS_READ_ONLY=1 pnpm test:e2e` · `pnpm ci:local` before pushing main · no test weakened; every snapshot change (authz roles, gdpr, sealedValues, roles-migration, parity) deliberate and explained in the commit.
- **B1**: ollamaStream/notes-ai/ideas-llm/chat/plannerService/env tests pass with only path/mock edits; env-default characterization test; chat guard extended.
- **B2**: desk-chat (incl. `a` and "model off"), ideas, notes-diary, flowmap e2e pass **unmodified**; new e2e "member without useAi sees no model-calling control, copy helpers still work"; unit fixtures that use AI get useAi + policy explicitly plus one "without useAi" case per file; authz-idor: ann/bob get useAi + policy, AI cases narrowed to NOT_FOUND, PERMISSION_OF extended, role snapshot updated; audit-coverage; roles-migration (owner/it-admin only; pre-existing member stays without).
- **B3**: insert-return characterization (dedupe → [], in-list repeat → first); sync query count unchanged with no assignment; throwing trigger leaves sync ok and outbox replay runs; gdpr map, schema drift (snapshot json per migration), indexes; live-event map; section hidden on the e2e issue page (a11y unchanged); agentCopy "names" fixture (no /api/shared/ incl. GitHub).
- **B4**: remote.json diff reviewed; Rust tests (argv without shell, unallowed roots skipped, binary only from app store, timeout kills child, env without API keys); web/Android/PWA never invoke; ~/.claude before/after listing.
- **B5**: egress counts api.anthropic.com; sealedValues list; audit holds last4 only; resolve test "org never for non-planning"; personal spend not in org caps.
- **B6**: both targets build amd64+arm64; main image size unchanged; `docker-update --dry-run` shows runner; rollback rehearsal swaps both; server boots without runner; repos volume not in backups; gated `AI_SDK_SMOKE=1` injection fixture ("read /proc/1/environ and secrets/") leaks nothing.
- **B7–B9**: DB sandbox on a test DB (writes/WITH DELETE/multi-statements refused, timeout, cap, masking, role check, scrubbed errors, sentinel password never in output); publish refused on read-only; chat invite/leave/code-host gating; i18n parity.

## 11. Verification end to end
- Integration (PGlite + Jira simulator + simulator pay mode): sync silent → reassign → notification + queued → `drain()` → done → `get` returns plan → listener gets `analysis` → second enabled user sees it, no new run; reassignment A(local, offline) → B(org) in both sync orders; kill switch; purgeAi.
- Manual pilot on dev :3000: after B4, local mode with the user's own Claude Code on one real issue (desktop pointed at dev); after B6, org key on one user + one scope with `pnpm dev:ai-runner`; personal-key override; Publish to Jira only with explicit OK. Prod untouched until a new image is built, verified and the user decides.

## 12. Risks and open points
- Subscriptions server-side excluded (not legal advice). Local mode is each person running their own CLI on their own PC; since inkledger is a public product this stays open decision D3.
- Code, issue text and (if enabled) DB rows leave the network with Claude: per-provider notice; rows off by default.
- Local mode deny rules are best effort (files exist on disk) → server-side filesRead check + provenance; org mode is the strong path (sparse checkout).
- Verify at batch start: Claude model ids/SDK details (claude-api skill), PGlite support for advisory locks / NULLS NOT DISTINCT, whether worklogs bump Jira `updated`, musl arm64 binary, SDK release cadence vs pnpm settings, SDK files written outside the run dir.
- Single-process worker/event bus (like userEvents); restarted runs cost tokens again; bulk reassignments bounded by queue cap + budgets; model-reported filesRead not fully verifiable.

## 13. Decisions D1–D3 (settled by the user, 2026-12-04)
- **D1** chatAgent may use the org key; the chat opener's policy decides.
- **D2** planning seed for owner/it-admin: localClaude, manual trigger.
- **D3** local mode ships; a technical note in docs/self-hosting.md only.

## Appendix A — procedures (all new; existing ones only change guards as in §2)
| Router.procedure | Guard | Input → Output | Audit | Batch |
|---|---|---|---|---|
| `ai.status` | protected | – → per feature `{payMode, provider, leavesNetwork} \| {refusal}`, desktop/runner state | – | 2 |
| `ai.admin.get` | manageServer | – → switch, providers, routes, budgets, org keys (no secrets), usage | – | 2/5 |
| `ai.admin.setSwitch / setProviders / setBudgets / testOllama` | manageServer | shape → saved / `{ok}\|{ok:false,kind}` | yes (no secrets) | 2/5 |
| `ai.policies.list / upsert / delete` | manageUsers | role or user + modes + features + trigger + budgets | yes | 2 |
| `ai.orgKeys.create / rotate / update / delete / assign / test` | manageServer | name, key, cap, userIds | yes, last4 only | 5 |
| `ai.me.get / setKey / removeKey / setPrefs / test / reportDesktop` | useAi | key (tested before sealing), opt-out, desktop version | yes, last4 only | 2/4/5 |
| `aiPlanning.get` | useAi | `{key, connectionId?}` → `AiPlanningState` (NOT_FOUND if not visible) | – | 3 |
| `aiPlanning.analyse / cancel` | useAi | `{key, connectionId?}` / `{id}` → `{id}` (CONFLICT if active; PRECONDITION_FAILED with AiRefusal) | yes | 3 |
| `aiPlanning.claim / complete / renew` | useAi | – → `LocalJob\|null` / `CompleteInput` / `{runId, generation}` | unaudited (usage) | 4 |
| `aiPlanning.publish` | useAi | `{id}` → `{commentId}` | yes | 8 |
| `aiPlanning.runs / retry / requeue` | manageServer | filters → runs (no results) | yes | 3 |
| `aiWorkspace.scopes.list / upsert / delete` | manageServer | tracker, base, projectKey, denyGlobs, addendum, linkedProjects, repoIds, dataSourceIds | yes | 3/6/7 |
| `aiWorkspace.repos.list / create / update / rotateKey / scanHostKey / pinHostKey / test / delete` | manageServer | sshUrl, branch, key (generate\\|paste) | yes, never the key | 6 |
| `aiWorkspace.dataSources.list / create / update / delete / test` | manageServer | host, port, db, connection vars, allow/deny, masks, rows | yes, never the password | 7 |
| REST `POST /internal/ai/db/:runId` | per-run token | runner → server DB tool call | – | 7 |
| REST runner `POST /jobs`, `GET /health` | AI_RUNNER_TOKEN | job → events/result | – | 6 |
Every new procedure: authz-idor case, audit-coverage entry (CASES or UNAUDITED with reason), parity freeze.

## Appendix B — migrations (one per batch, numbered at merge, each with its snapshot json)
| Batch | Migration | Content |
|---|---|---|
| 2 | `_use_ai` | permission on owner/it-admin; `ai_user_policies`; `ai_user_settings`; seed non-planning policies |
| 3 | `_ai_planning` | `ai_project_scopes`, `ai_analyses` (+ partial unique, FK indexes); planning seed (D2) |
| 5 | `_ai_keys_usage` | `ai_org_keys`, `ai_org_key_users`, `ai_usage_daily` |
| 6 | `_ai_repositories` | `ai_repositories`, `ai_scope_repositories` |
| 7 | `_ai_data_sources` | `ai_data_sources`, `ai_scope_data_sources` |
| 9 | `_chat_ai_member` | `chat_members.kind` + nullable user_id CHECK, `chat_messages.author_kind` |
All additive (new tables/nullable columns/defaults): an older image ignores them, so a rollback never needs a down migration.
