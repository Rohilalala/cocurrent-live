# aditya — FND-01 milestone 2 final coverage correction — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **tested implementation `d69a8d867607`**
Machine-readable `FND-01-05-report.json`, valid via the Python validator and this package's own
`validateAgentReport`. Adoption plan revision 3: `FND-01-03-adoption-plan.md`. All earlier
reports preserved.

**F7 and F8 stay closed** — their controls, the F1–F4 regressions and the literal
candidate/profile/snapshot vectors are all preserved. This round closes the one remaining
defect in each of F5 and F6.

## Both defects reproduced first

| | Before | After |
|---|---|---|
| **F5** altered mapping, original digest | `problems: []`, `covered:[…,'acc.never-approved']` | `NOT_AN_APPROVED_PROFILE`, `coverage.ok:false` |
| **F5** altered profile *content* | — | `PROFILE_NOT_FOR_THIS_JOB` (digest recomputed) |
| **F5** genuine profile, forged echo | — | `ACCEPTANCE_MAPPING_MISMATCH` |
| **F6** 2→1 participants, both `excludedSessions:[]` | `cleared:true, reasons:[]` | `cleared:false`, `PARTICIPANTS_DROPPED` (names `session.ui`) |
| **F6** missing old selection | — | `MISSING_FAILURE_SELECTION` |
| **F6** unbound selection | — | `FAILURE_SELECTION_UNBOUND` |
| control: same participants, valid pass | `cleared:true` | `cleared:true` (unchanged) |

## What was actually wrong

Both were the same error, worth naming precisely: **a check that looked like enforcement while
validating a value the caller also supplied.**

F5 compared a mapping's `checkProfileDigest` *string* against the job. The caller supplied the
content and the string, so a clone with rewritten `acceptanceIds` and an untouched digest
sailed through. My revision-2 claim that this was impossible was false; the adoption plan now
says so rather than quietly dropping it. The consuming APIs take the approved `CheckProfile`
and **recompute** its digest, so content and identity cannot be decoupled by the caller.
`approvedProfileProblems` re-establishes shape at runtime and refuses a raw mapping outright.
`approvedMappingFromProfile` survives as a derivation helper only.

F6 stored the failing candidate's digest and never used it — only excluded-session arrays were
compared, which say nothing about the universe, since a candidate can carry no exclusions and
simply select fewer participants. My own test had *relabelled* an exclusion rather than
removing a participant, which is why it passed: a test that did not test the thing it claimed.
`decideFailureClearing` now requires a `ResolvedFailureSelection` bound to
`existingFailure.candidateDigest` and compares actual included session identities.

One judgement worth flagging: containment compares **session identities, not snapshot hashes.**
A repaired source is *expected* to hash differently, so requiring hash equality would make it
impossible for any fix to clear anything. Supersets are accepted; a newer source position is
explicitly not treated as proof of broader coverage.

Coverage scope is now explicit. An empty `uncovered` from a profile-scoped result means only
that the profile's own criteria were covered — the approved graph may require criteria the
profile never mentions. Callers opt into a project-scoped answer and get those back in
`unmapped`, so nobody reports a clean project from a thin profile.

## Ownership resolved (server not implemented)

Per-session intent currency is **server-owned**, checked when selecting each persisted
snapshot; the runner never invents one global `intentRevision`. Attempt ordinals are
**server-assigned**, monotonic per project, allocated in the attempt-creation transaction
before dispatch, with attempt, ordering and failure data resolved atomically on result
application so a stale read cannot clear a newer observation. No clock, no runner-supplied
ordinal. The `buildContext` signature remains an **owner-review gate** with Aayush; meanwhile
`toWireContextBundle` refuses a revision mismatch rather than stamping a revision on old text.

## API changes (adoption plan revision 3)

`executionEvidenceProblems(e, job, CheckProfile)`; `acceptanceCoverage(e, job, CheckProfile,
allRequiredAcceptanceIds?)` with `scope` and `unmapped`; `decideFailureClearing` takes
`profile` and a required `failureSelection`. `approvedProfileProblems` is new.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `node --input-type=module <coordinator reproduction script> (BEFORE)` | 0 | passed |
| `node --input-type=module <same cases> (AFTER)` | 0 | passed |
| `pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts (F5 controls)` | 0 | passed |
| `pnpm test:contracts (F6 controls)` | 0 | passed |
| `pnpm test:contracts (F7/F8 and vectors preserved)` | 0 | passed |
| `pnpm --filter @cocurrent/server test` | 0 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo>` | 0 | passed |
| `PostgreSQL integration suite` | None | not_run |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da925 HEAD` | 0 | passed |
| `ownership check over changed paths` | 0 | passed |

238 offline tests, up from 228. **No new database run** — `apps/server/src`, migrations,
`infra` and the lockfile are byte-identical to accepted `e28398ea`, so its 22 PostgreSQL
checks stand. Development database untouched.

## Still open

Nothing is adoptable: no owner has reviewed these interfaces. Execution provenance is not
implemented and not simulated. The authoritative universe of required acceptance criteria
comes from the approved graph and is not produced here. Auth/session skeleton is next;
FND-02 blocked.
