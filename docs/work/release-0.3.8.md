# Status: 0.3.8 and after

## Decisions
- 0.3.8 has the fixes alone, 0.3.9 the access rules alone. What was planned with them follows in 0.3.10; OpenBao is
  0.4.0, and optional: secrets sealed in the database stay for who has none.
- The Dashboard's totals follow the bucket/All switch. The timeline, the holes and the goal are on all the time.
- OpenBao: only with a person's identity, never an account of inkledger's. Background sync by the delegation of
  people an administrator names. A trial first, beside 0.3.10, then a plan of its own.
- The proofs on a real Postgres are one list (`scripts/races.mjs`), run by CI's `check` and by `ci:local`.

## 0.3.8
- [x] Proofs on a real Postgres in CI
- [x] Copies, git hosts and the access check

## 0.3.9
- [x] One rule for what may be given, and one list of every way in (`api/access-matrix.test.ts`), run by CI
- [x] What was ended stays ended: restores, a cluster's too (`scripts/restore-access.ts`), and accounts turned on again
- [x] No migration: an update is blue/green, and goes back to 0.3.8 on the same database

## 0.3.10
- [ ] Saving plans: `api/work/raceProof.ts` covers updates, assessments, answers and accounts deleted
- [ ] Dashboard by bucket
- [ ] What the trials left from 0.3.7 find (SSH key with a real host, Windows, a Linux server)

## 0.4.0
- [ ] OpenBao: the trial, its plan, the work, a security review
