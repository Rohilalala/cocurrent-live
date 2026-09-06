# aditya — FND-01 milestone 2 correction — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **tested implementation `ce4a4a14e6a8`**
Machine-readable `FND-01-04-report.json`, valid via the Python validator and this package's own
`validateAgentReport`. Adoption plan revision 2: `FND-01-03-adoption-plan.md`. Earlier reports
preserved.

**Scope: the F5–F8 correction only.** No interface freeze, no owner review, no consumer
adoption, no auth/session work, no FND-02.

## Every defect reproduced before it was fixed

Ran the coordinator's own script first, then again after. Before / after:

| | Before | After |
|---|---|---|
| **F5** invented acceptance ID | `problems: []`, `covered:['acc.never-approved']` | `ACCEPTANCE_MAPPING_MISMATCH`, `coverage.ok:false` |
| **F6** pass with `exitCode:1` | `mayClearFailure: true` | `cleared:false` (`EVIDENCE_INCONSISTENT`) |
| **F6** wrong candidate | `mayClearFailure: true` | `cleared:false` (`NOT_THE_CURRENT_CANDIDATE`) |
| **F7** revision-2 bundle | emits `specRevision:3`, stale text | refused, `BUNDLE_REVISION_MISMATCH` |
| **F7** cross-project session | accepted | refused, `PROJECT_MISMATCH` |
| **F8** `specRevision - 1` | `[]` | `spec_revision_mismatch` |
| **F8** invented image kind | `[]` | `UNKNOWN_IMAGE_IDENTITY_KIND` |
| **F8** `MAX_SAFE_INTEGER + 1` | `[]` | `BAD_SEQUENCE` |
| **F8** shared manifest hash | `[]`, duplicate list | `DUPLICATE_MANIFEST_HASH` |

## What was actually wrong

F5 and F6 were the same mistake twice: **a self-reported label standing in for an
authority.** Coverage trusted the acceptance IDs a runner echoed instead of the approved
profile. Clearing trusted `status === 'passed'` plus a source position instead of the
validation sitting two functions away — `mayClearFailure` returned `true` for evidence
`executionEvidenceProblems` rejected in the same breath. That function is **removed**, not
commented.

Coverage now derives from an `ApprovedCheckMapping` built *from* the profile, so its digest
is computed over the same content and an unrelated mapping cannot ride along with a matching
string. A report may narrow what it claims, never widen it. `acceptanceCoverage` validates
first and returns a union, so a passed label with a nonzero exit earns nothing.

`decideFailureClearing` requires validated evidence matching the current job, exact candidate
identity, re-proof of the failure's checks, coverage no narrower, no dropped participant, and
a **server-assigned attempt ordinal** — never a clock, because two attempts of one candidate
share a source position. `compareSourcePosition` remains, renamed and documented as partial.

F7 was the same shape inverted: producing a *current-looking* wire object from stale content
is worse than refusing, because everything downstream then reads healthy. Now a union that
refuses. `DomainContextBundle` also regains Aayush's domain results —
`prerequisiteTaskIds`, `contractBoundaries`, `renderedBytes`, `budgetBytes`,
`blockedReasons[].ids` — and `decideCanStart` represents prerequisites, ambiguity and scope
eligibility rather than claiming full eligibility while those facts had no representation.

F8 was under-validating a boundary I had called internal. Internal is not validation-free
once a queue sits in the middle, and a TypeScript annotation checks nothing at runtime. It
was also accepting values canonical hashing would later refuse; a paired test now asserts
`candidateDigest` throws on the same input.

## Two claims of mine that were wrong

A revert does **not** reproduce an earlier manifest hash, and identical files in two sessions
do **not** collide — the pre-image already contains `sessionId` and `sequence`. And a registry
**index** digest is immutable; it merely needs platform resolution. Both corrected in code,
docs and the adoption plan.

## Adoption plan revision 2 — one withdrawal

Revision 1 told Priyanshu to replace `CheckExecutionEvidence` and his freshness logic.
**Withdrawn.** His `verificationEligibility` / `evidenceProblems` / `evidenceCurrency` are
more complete than my helpers in the overlapping area, including `COVERAGE_LIMITED` and the
same-revision ordering limitation. His own comment says the input "carries no attempt or
coverage identity that could prove one set contains another" — that is precisely the gap
`decideFailureClearing` fills, as a layer **above** his check.

Breaking API changes are listed explicitly in the plan so callers adapt honestly.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `git fetch origin '+refs/heads/*:refs/remotes/peer-review/*'` | 0 | passed |
| `node --input-type=module <coordinator reproduction script> (BEFORE)` | 0 | passed |
| `node --input-type=module <same script> (AFTER)` | 0 | passed |
| `pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts (F5 controls)` | 0 | passed |
| `pnpm test:contracts (F6 controls)` | 0 | passed |
| `pnpm test:contracts (F7 controls)` | 0 | passed |
| `pnpm test:contracts (F8 controls)` | 0 | passed |
| `pnpm test:contracts (golden vectors preserved)` | 0 | passed |
| `pnpm --filter @cocurrent/server test` | 0 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo>` | 0 | passed |
| `PostgreSQL integration suite` | None | not_run |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da925 HEAD` | 0 | passed |
| `ownership check over changed paths` | 0 | passed |

228 offline tests, up from 205. **No new database run**, and none is required: `apps/server/src`,
migrations, `infra` and the lockfile are byte-identical to the accepted correction `e28398ea`,
so its accepted 22 PostgreSQL checks stand. The development database was never touched.

## Open gates

`buildContext` signature change (Aayush + Coordinator 1); where the server assigns
`AttemptOrdering.ordinal`; confirmation the server owns the per-session `intentRevision`
comparison. **Execution provenance is not implemented and not simulated** — nothing here
attests the approved image ran. No owner has reviewed any of this.
