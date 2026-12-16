# Stato: 0.3.1 — aggiornamenti forzati, cluster prod/canary dietro nginx, AI spegnibile

Piano approvato il 2026-12-16: ~/.claude/plans/stiamo-per-migrare-su-hidden-ritchie.md (non nel repo).

## Obiettivo e criteri di completamento
- Client (web/PWA, desktop, Android) bloccati sotto il minimo del server, avvisati se diversi; updater desktop firmato dalla release del tag del server; Android: link all'APK firmato.
- Cluster su un host Linux: N web + 1 worker + canary sul db di prod, dietro nginx con il certificato aziendale.
- Migrazioni compatibili applicate anche dal canary; prod tollera lo schema "avanti compatibile".
- Modulo AI spegnibile (spento sulle installazioni nuove), MCP/agent libero.
- Runbook del trasloco.

## Vincoli e fuori perimetro
- Tutto in 0.3.1; ci:local una volta, alla fine. Tag/push/deploy solo con OK esplicito.
- Auto-install Android fuori perimetro (0.3.1 = link).
- feat/widget-minimize entra in main per primo; aggiunte in native.ts in un blocco a parte; capabilities: solo remote.json.

## Decisioni
- Ruoli (INKLEDGER_ROLE all|web|worker|canary) al posto dell'elezione di un leader: un solo worker ha un nome DNS stabile per il callback del runner e nessuno split-brain.
- Canary: solo commit in main (migrazioni congelate quando arrivano sul db di prod), scrive sui tracker.
- Blue/green al posto del rolling; con migrazioni breaking fermo completo.

## Batch e avanzamento
- [x] Base: ruolo in api/lib/env.ts (role, runsBackground, ownsDb)
- [ ] S1 aggiornamenti (feat/update-check)
- [ ] S2 migrazioni compatibili (feat/migration-compat)
- [ ] S3 runtime cluster (feat/cluster-runtime)
- [ ] S4 stack/nginx/deploy/runbook (feat/cluster-deploy)
- [ ] S5 AI/MCP (feat/ai-switch)
- [ ] Integrazione + attacchi finali + prova cluster
- [ ] Gate completo + ci:local

## Verifiche
| Comando | Ambito | Esito |
| ------- | ------ | ----- |

## Blocchi e prossima azione
- Prima del tag servono dall'utente: TAURI_SIGNING_PRIVATE_KEY(+PASSWORD), APPLE_CERTIFICATE(+PASSWORD)/APPLE_SIGNING_IDENTITY (identità self-signed), ANDROID_KEYSTORE_* ; nuova macchina pronta.
