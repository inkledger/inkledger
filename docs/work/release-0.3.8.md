# Status: 0.3.8

## Goal
Checks asked for by the independent review of 0.3.7, the Dashboard's totals by bucket, secrets in OpenBao
with each person's own identity (a trial first).

## Decisions
- The Dashboard's totals follow the bucket/All switch. The timeline, the holes and the goal are on all the time.
- OpenBao: only with a person's identity, never an account of inkledger's. Background sync by the delegation of
  people an administrator names. A trial first, then a plan of its own.
- The proofs on a real Postgres are one list (`scripts/races.mjs`), run by CI's `check` and by `ci:local`.

## Batches
- [x] Proofs on a real Postgres in CI
- [x] Copies, git hosts and the access check
- [ ] Saving plans: `api/work/raceProof.ts` covers updates, assessments, answers and accounts deleted
- [ ] Dashboard by bucket
- [ ] Independent review, and its fixes
- [ ] OpenBao: the trial
