# Analysis-owner interface review of the shared evidence boundary

Reviewer: priyanshu, owner of `packages/analysis`. Referenced by report ANA-01-7.
Review only. No production code, dependency, shared schema or root tooling changed.

## Peer source actually read

Fetched read-only into `refs/peer/aditya/w0` (`git fetch origin refs/heads/agent/aditya/w0:refs/peer/aditya/w0`).
No checkout, reset, merge or peer write; my branch stayed at `e4b2b8db…` throughout.

| What | SHA | Subject |
|---|---|---|
| Implementation reviewed | `ce4a4a14e6a828b18eaa2b67a48015514763fb37` | FND-01 milestone 2 correction: close F5-F8 |
| Report head reviewed | `a61579b48c3d75385a3254800d8ec158731d83c9` | report, adoption plan revision 2, checkpoint |

Read at those SHAs: `packages/contracts/src/{evidence,runnerjob,fixtures,index,canonical,snapshot}.ts`,
`packages/contracts/src/generated/protocol.ts` (surface only), `coordination/reports/aditya/FND-01-03-adoption-plan.md`
(revision 2), root `package.json`, `tsconfig.json`, `tsconfig.base.json`, `pnpm-workspace.yaml`,
`packages/contracts/{package.json,tsconfig.json}`.

**Newer peer work is visible and is NOT reviewed or adopted here**, identified separately as
this dispatch requires: `d69a8d8` ("FND-01 milestone 2: close the remaining F5/F6 coverage
boundaries") and `c3fe40df722680952a35f5c278f6af59a3ed409f` ("FND-01-05: final coverage
correction report, adoption plan revision 3"), which touch
`packages/contracts/src/evidence.ts`, its test, `docs/CONTRACTS.md` and adoption-plan
revision 3. Every statement below describes `ce4a4a1`/`a61579b` only. If `d69a8d8` already
repairs F5/F6, the two verdicts marked *pending F5* and *pending F6* should be re-checked
against that source rather than against this note.

Carried forward, not rediscovered: **F5** (a cloned `ApprovedCheckMapping` with a replaced
acceptance ID but the approved digest label is still accepted) and **F6** (an api-only current
job can clear an api+ui failure when both excluded arrays are empty) are known, assigned and
still open at `ce4a4a1`. I confirmed both are consistent with the source I read and did not
re-derive them. Aditya's F7/F8 context/job corrections are accepted and I make no claim about
them.

---

## 1. Field-by-field compatibility

Six layers, kept apart deliberately. Overlapping names across layers do not mean equivalent
authority: `snapshotHashes` appears in three of them with three different obligations.

### Layer A — source identity (what was captured)

| Mine | Theirs | Verdict |
|---|---|---|
| `SnapshotSummary.sessionId` | `RunnerJobParticipant.sessionId`, `ResolvedSnapshotIdentity.sessionId` | compatible, same meaning |
| `SnapshotSummary.manifestHash` | `RunnerJobParticipant.manifestHash` | compatible |
| `SnapshotSummary.sequence` | `RunnerJobParticipant.sequence`, `ResolvedSnapshotIdentity.sequence` | compatible |
| `SnapshotSummary.epochId` / `.specRevision` | `RunnerJob.epochId` / `.specRevision`, also on `ResolvedSnapshotIdentity` | compatible; theirs is authoritative because the server resolved it |
| `SnapshotSummary.intentRevision` | `ResolvedSnapshotIdentity.intentRevision` | compatible field, **different owner**: comparing it to the session's current intent is server-owned (their item 5, and the coordinator decision). My `context.intentrevision` finding compares the snapshot against the *declared scope* only and stays a coordination risk, not a currency decision |
| `SnapshotSummary.files[]` | **absent** | mine only. Used exclusively for path/scope classification, never for identity. Nothing to adopt |
| **absent** | `ResolvedSnapshotIdentity.projectId`, `.baseCommit` | theirs only; both are server facts my package never needs to re-derive |

Semantic difference to keep visible: my `SnapshotSummary` is an **observation view** used to
classify declared scope against saved paths. `RunnerJobParticipant` is a **selection record**
of what the server chose to verify. They must not be merged into one type even though four
fields coincide.

### Layer B — participant association and order

| Mine | Theirs | Verdict |
|---|---|---|
| `currentSnapshotHashes(snapshots)` sorts by `sessionId`, then `evidenceCurrency` compares as a **multiset** | `orderParticipants` / `candidateSnapshotHashes(job)` sort by `sessionId` via `comparePaths`; `executionEvidenceProblems` compares **element-wise** | theirs is strictly stronger and closes my disclosed gap |
| ordering reported through `identityGaps`, never enforced | `SNAPSHOT_SET_MISMATCH` on any order or content difference | adopt theirs as the authority; my multiset comparison becomes redundant once a `RunnerJob` is an input |
| duplicate manifest hashes tolerated defensively | `runnerJobProblems` rejects `DUPLICATE_MANIFEST_HASH` and `DUPLICATE_SESSION` | compatible with my I1 position; the manifest pre-image carries `sessionId` and `sequence`, so the withdrawn equal-overlay claim stays withdrawn |

Golden vector `session.api → f000…0`, `session.ui → 0000…0` in their `fixtures.ts` is the same
discriminating pair as my conformance case `identity.session-order-vs-hash-order`. Two
independent fixtures of one rule; at adoption I would assert my case against
`candidateSnapshotHashes` rather than keep a second opinion.

### Layer C — execution consistency (is this record self-consistent?)

`CheckOutcome` is **field-identical**: `checkId`, `acceptanceIds`, `exitCode`, `result`,
`evidenceRef`, theirs `readonly`. My `CheckExecutionEvidence` maps onto their
`ExecutionEvidence` as follows:

| Mine | Theirs | Verdict |
|---|---|---|
| `candidateId` | `candidateDigest` + `attemptId` | mine conflates two facts; theirs is correct. Adopt both |
| `epochId`, `specRevision`, `checkProfileDigest` | same | compatible |
| `runnerImageDigest` | `executedImageDigest` | rename; theirs names the fact honestly (what executed, not what was approved) |
| `snapshotHashes` | `snapshotHashes`, session-ordered | compatible with the ordering upgrade above |
| `status`, `excludedSessions`, `checks[]` | same | compatible |
| **absent** | `candidateDigest` comparison against `candidateDigest(job)` | mine cannot do this without a job; that is the input I lack |

Two concrete semantic conflicts, both worth a decision rather than a silent merge:

1. **`failed` with a null exit.** Mine allows it (a killed or timed-out check has no exit
   code) and requires only that a non-null exit be non-zero. Theirs raises
   `FAILED_WITHOUT_NONZERO_EXIT` for `exitCode === null`. Under theirs a runner that kills a
   check on timeout must synthesise a non-zero exit, which is a runner obligation nobody has
   agreed to. Named change requested, not a unilateral edit on my side.
2. **What `incomplete` means.** Mine treats `incomplete` as *authoritative but
   coverage-limited*: the checks that ran are real results, the candidate simply proves less
   than the project (this is how my `coverage.excluded-cannot-clear-broader-failure` case
   behaves, and how G13 reads). Theirs lists `incomplete` in `NO_EXECUTION_STATES`, so an
   `incomplete` evidence carrying any outcome is rejected as
   `EXECUTION_IN_NON_EXECUTING_STATE`. Combined with my
   `STATUS_PASSED_WITH_EXCLUDED_SESSIONS` rule, the two packages leave **no legal encoding**
   for "the attempt ran and a required participant was missing". That is the one contract
   decision this review is blocked on; two options are in section 3.

One gap in theirs that my rules cover: `superseded` appears in neither `NON_TERMINAL_STATES`
nor `NO_EXECUTION_STATES`, so `executionEvidenceProblems` accepts a `superseded` attempt and
`acceptanceCoverage` will credit its passing checks. `decideFailureClearing` catches it only
through `STALE_ATTEMPT`, and only when ordering is supplied. My `evidenceAuthority` classifies
`checking`, `cancelled` and `superseded` as non-final and refuses all three. Keep mine; a
matching rule upstream would be an improvement.

### Layer D — approved check coverage (what may this prove?)

| Mine | Theirs | Verdict |
|---|---|---|
| acceptance ids = union of the report's echoed ids and the approved graph's `verified_by` edges | `ApprovedCheckMapping` derived from the approved `CheckProfile`; `UNAPPROVED_CHECK`; `ACCEPTANCE_MAPPING_MISMATCH` for any widened claim; coverage computed only from the mapping | theirs is stronger and is the right authority. Adopt (their item 6) |
| coverage decides only `verifiedCheckIds` | `acceptanceCoverage` returns a discriminated union so an invalid evidence cannot silently yield coverage | compatible with my eligibility gate; the union shape is better |

**Pending F5, consumer view:** `executionEvidenceProblems(evidence, job, mapping)` trusts
`mapping.checkProfileDigest` as a label and never re-derives it from `mapping.checks`. As a
consumer I cannot tell an authentic mapping from a clone with one acceptance id swapped. The
shape I need is either `(evidence, job, profile: CheckProfile)` with the mapping derived
inside, or a mapping that is re-validated against approved profile content before use. I am
not asking for a new design, only naming the consumer-visible signature so the repair lands
once.

### Layer E — attempt ordering

| Mine | Theirs | Verdict |
|---|---|---|
| `ReconcileContext { atRevision, verifiedCheckIds }`; same-revision ordering documented as impossible locally | `AttemptOrdering { attemptId, ordinal, currentOrdinal }`; `STALE_ATTEMPT`; `ORDERING_NOT_FOR_THIS_ATTEMPT`; `MISSING_ORDERING` | theirs closes my documented gap exactly as I asked. Adopt as a caller-supplied input |
| `reconcile.same-revision-delayed-observation` is my pending case | ordinal comparison, server-assigned in the attempt-creation transaction, checked atomically when results are applied | the coordinator decision matches; my case can flip from pending to executed once the ordinal reaches me |

`compareSourcePosition` is a partial relation and is documented as one. I will use it, if at
all, as a low-level relation only; it does not replace `evidenceCurrency`, which also checks
epoch, profile digest, image and the snapshot set. Their revision-2 plan says the same.

### Layer F — provenance

Neither package implements it and neither should claim it. My trusted-fixture stdout line is a
local fixture result; `executedImageMatchesApproved` compares two assertions. Both are
configuration-level facts. Attestation that the approved image actually ran is upstream and
unimplemented; it stays a pending gate in my `fixtures/trusted-check/index.json` and in their
open decisions list.

---

## 2. One concrete processing sequence

Boundaries named at each step. Analysis is never the persister and never the authenticator.

1. **apps/server (Aditya)** authenticates the worker connection and the device credential, and
   parses the worker response at runtime. A TypeScript annotation is not a check; the payload
   crossed a process boundary.
2. **apps/server** resolves, from its own persistence and never from the payload: the approved
   `CheckProfile` content, the current `RunnerJob`, the current `SourcePosition`, the current
   attempt ordinal, and the `ExistingFailure` record for any open failure on these checks.
3. **@cocurrent/contracts** `executionEvidenceProblems(evidence, job, mapping-derived-from-profile)`
   rejects contradictions and identity mismatches. Rejected evidence never proceeds.
4. **apps/server** compares the attempt ordinal and the source position; a stale observation is
   discarded here, before analysis sees it.
5. **packages/analysis** `classify(candidateInputs, approvedGraph)` computes coordination risks
   from declared scope and saved paths, and evidence-derived findings from the evidence the
   previous steps admitted. My `verificationEligibility` / `evidenceProblems` /
   `evidenceCurrency` still run: they are the last local gate and they are cheap. A current
   **mixed failed** candidate still contributes its correctly scoped passed checks, which my
   `mixed.failed-candidate-one-pass-one-fail` case pins and their asymmetry rule agrees with.
6. **packages/analysis** `reconcileFindings` produces a **proposed** lifecycle transition. It
   persists nothing.
7. **apps/server** calls `decideFailureClearing` for every proposed resolve of a `test`
   finding and applies the transition **only** where `cleared === true`, inside the same
   transaction that re-checks the current ordinal.

**Where the resolve is held.** Today `reconcileFindings` resolves an evidence-bound finding
when `context.verifiedCheckIds` contains one of its affected ids. If the server passed
`verifiedCheckIds` computed from coverage and *then* ran `decideFailureClearing`, a failed
clearing check could only append a warning after a resolve was already produced. The fix is an
input change, not an ordering convention: `verifiedCheckIds` should be replaced by
`clearedCheckIds`, which the server may populate only from a `decideFailureClearing` result
with `cleared === true`. A resolve then becomes unrepresentable without the stronger gate
having already succeeded, and the failure mode cannot return through a caller who forgets the
order. Exact delta in section 3.

---

## 3. Minimal input and export changes

Nothing below is implemented. Each new fact names its authoritative source.

### `packages/analysis` (mine)

| Change | Authoritative source of the new fact |
|---|---|
| `CurrencyContext` gains `job: RunnerJob` and `approvedProfile: CheckProfile`, replacing `activeCheckProfileDigest` and `activeRunnerImageDigest` | apps/server, from the approved profile record and the resolved job |
| `evidenceCurrency` delegates ordering and image comparison to `candidateSnapshotHashes(job)` and `executedImageMatchesApproved(job.runnerImageDigest, evidence.executedImageDigest)`; both `identityGaps` entries are then deleted rather than reworded | apps/server supplies the job; the comparison is shared code |
| `CheckExecutionEvidence` is replaced by the shared `ExecutionEvidence`; my local type is deleted | packages/contracts |
| `ReconcileContext { atRevision, verifiedCheckIds }` becomes `{ atRevision, clearedCheckIds, attemptIsCurrent }` | `clearedCheckIds` only from `decideFailureClearing(...).cleared === true`; `attemptIsCurrent` from the server ordinal comparison |
| `classify` signature unchanged | — |
| `findingId`, `FINDING_ID_HASH_LENGTH`, prefix validation, `ANALYSIS_NOT_PROVEN`, `evidenceProblems`, `evidenceAuthority`, `verificationEligibility`, `assertConsistentEvidence`, `ignoredEvidence`, `reconcileFindings` all retained | mine; their plan item 2 agrees |

### `packages/contracts` / apps/server (theirs), stated as consumer requirements

| Request | Why |
|---|---|
| F5 repair: derive the mapping from approved profile content inside the validator, or re-validate a supplied mapping against it | a digest label on a caller-supplied object is not authority |
| F6 repair: `ExistingFailure` gains the failure's **included** participants and the failing job/candidate identity; `decideFailureClearing` proves the current selection contains them | empty excluded arrays do not establish included coverage |
| Decide the `incomplete` encoding (section 1, Layer C, item 2) | otherwise a partially covering attempt has no legal representation |
| Decide `failed` with `exitCode: null` | a killed or timed-out check |
| Consider treating `superseded` (and `cancelled`) as proving nothing in `executionEvidenceProblems` | today a superseded attempt can earn coverage |

### The four pending conformance gates, resolved concretely

| Gate (conformance case) | Resolution | When my package may proceed |
|---|---|---|
| approved runner-image comparison (`identity.unchecked-runner-image`) | shared `executedImageMatchesApproved`, refusing `IMAGE_MISMATCH` and `MUTABLE_IMAGE_REFERENCE`; the *public* schema still allows `minLength: 1`, so only the internal validator enforces immutability | as soon as `job` is a classification input. Case flips from pending to executed |
| session-ID-to-hash ordering (`identity.session-order-vs-hash-order`) | shared `candidateSnapshotHashes(job)` compared element-wise; refuses `SNAPSHOT_SET_MISMATCH` | same moment; my multiset comparison retires and the case becomes an executed refusal |
| historical/current included-participant coverage (`coverage.excluded-cannot-clear-broader-failure`) | **stays upstream**, pending the F6 repair. `decideFailureClearing` must refuse with `COVERAGE_TOO_NARROW` / `PARTICIPANTS_DROPPED` computed from included participants | only after F6 lands. Until then my `COVERAGE_LIMITED` non-resolving outcome is the safe fallback and must not be relaxed |
| same-revision attempt ordering (`reconcile.same-revision-delayed-observation`) | **stays upstream**: the server assigns the monotonic ordinal in the attempt-creation transaction and re-checks it atomically when applying results; `decideFailureClearing` refuses `STALE_ATTEMPT` | when `attemptIsCurrent` / `clearedCheckIds` reach `reconcileFindings`. `atRevision` alone never suffices |

Execution provenance is deliberately absent from that table. It is not a shape, a label or a
digest comparison, and no fixture of mine can stand in for it.

---

## 4. Adoption map

**Replace with shared code:** `canonicalJson` and `sha256Hex` from `src/canonical.ts`.
**Retain locally:** `findingId`, `FINDING_ID_HASH_LENGTH` and the prefix validation, all of
`classify`, `paths`, `graph`, `findings`, `consistency`, `evidence` (minus the delegated
comparisons), and every fixture.

Two named risks in that one replacement, neither blocking:

- Their canonicaliser sorts object keys by **code point** (`compareCodePoints`); mine sorts
  with the default comparator, which is **UTF-16 code-unit** order. The two disagree for
  supplementary-plane keys: `['＀','😀']` sorts as `["😀","＀"]` under mine and `["＀","😀"]`
  under theirs. Every finding-id subject I build today has ASCII keys, so no current id moves,
  but this is a latent identity change. At adoption I will pin a golden finding-id vector
  computed before the swap and assert it after.
- Their canonicaliser throws `CanonicalJsonError`, mine throws `CanonicalError`; it also
  rejects strictly more (array holes, non-plain prototypes, lone surrogates, cycles). My
  canonical tests change their expected error type, and the extra refusals are welcome.

**Generated wire types:** consume `Finding` and friends from
`export type * from "./generated/protocol.js"` and add a type-level parity assertion that my
emitted `Finding` is assignable to the generated one, replacing my hand-rolled structural
check in `test/wire-compatibility.test.ts` with a compiler-checked one.

**Import, readonly and ESM changes**, all mechanical but real:

- every internal specifier moves from `./x.ts` to `./x.js` under `moduleResolution: nodenext`;
- `verbatimModuleSyntax` is already satisfied (I use `import type` everywhere);
- `noUncheckedIndexedAccess` requires guarding every `array[0]` and `match[1]` I currently
  index directly — `problems[0].detail`, `stepViolations[0]`, `lines[lines.length - 1]`, the
  allowlist match in the trusted-check driver;
- `exactOptionalPropertyTypes` affects `CandidateInputs.activeRunnerImageDigest?: string | null`
  (which the job change removes anyway);
- shared types are `readonly` and use `readonly T[]`; my signatures take mutable arrays and my
  helpers sort copies, so the boundary functions need `readonly` parameter types.

**Requests to Aditya (root and cross-package only):**

1. add `{ "path": "./packages/analysis" }` to the **root** `tsconfig.json` references;
2. confirm `"@cocurrent/contracts": "workspace:*"` as my only dependency, with `composite: true`
   and a `references` entry to `../contracts` in my own tsconfig, which I own;
3. **toolchain conflict, named:** root `engines` is `"node": ">=24.20.0 <25"`. My package
   declares `>=22.18.0` and the only runtime installed on my laptop is **v25.5.0**, which the
   root range excludes. I need either a widened range, a documented development exemption, or
   an accepted statement that I cannot run the workspace scripts locally. I will not silently
   edit root manifests to resolve this;
4. decide the test runner: root `test` is `pnpm -r --sequential test` and contracts uses
   `vitest run` (vitest 5.0.0 is a root devDependency). My `node --test` satisfies `pnpm -r test`
   as-is; migrating to vitest is a larger change I would rather make once, deliberately.

**The real verification sequence at adoption, none of it run yet:** `pnpm install` →
`pnpm -r --sequential build` (`tsc -b`) → `pnpm typecheck` → `pnpm lint`
(`oxlint --deny-warnings`) → `pnpm test`. Node type stripping has established nothing about
type correctness; my 113 passing tests are execution evidence only. No interface is frozen and
no successful compile is claimed until that sequence has actually run.

---

## 5. Owner verdict per surface

| Surface | Verdict | The exact remaining change |
|---|---|---|
| `CheckOutcome` | ACCEPTABLE_WITH_LISTED_CHANGES | decide `failed` with `exitCode: null` (killed or timed-out check) |
| `ExecutionEvidence` shape and identity fields | ACCEPTABLE_WITH_LISTED_CHANGES | rename understood; add a rule for `superseded` (and confirm `cancelled`) so a non-final attempt cannot earn coverage |
| Candidate identity: `RunnerJob`, `candidateDigest`, `candidatePreImage`, `orderParticipants`, `candidateSnapshotHashes` | ACCEPTABLE_AS_PROPOSED | none. This is the authority I asked for and it is stronger than mine |
| Approved profile identity: `CheckProfile`, `checkProfilePreImage`, `checkProfileDigest` | ACCEPTABLE_AS_PROPOSED | none |
| `ApprovedCheckMapping` and `acceptanceCoverage` | ACCEPTABLE_WITH_LISTED_CHANGES | the assigned **F5** repair; consumer-visible shape stated in Layer D |
| `ExistingFailure` and `decideFailureClearing` | ACCEPTABLE_WITH_LISTED_CHANGES | the assigned **F6** repair: carry the failure's included participants and failing-attempt identity, and prove containment |
| `AttemptOrdering` | ACCEPTABLE_AS_PROPOSED | none; matches the coordinator decision and my documented gap |
| `compareSourcePosition` | ACCEPTABLE_AS_PROPOSED | none, on the stated condition that it never replaces `evidenceCurrency` |
| `canonical` and `snapshot` helpers | ACCEPTABLE_WITH_LISTED_CHANGES | none from Aditya; my own golden finding-id vector before the swap, and the key-order note above |
| `fixtures` golden vectors | ACCEPTABLE_AS_PROPOSED | none. `GOLDEN_VECTOR_SCOPE` says exactly the right thing |
| `RunnerJob` staying internal with runtime validation | ACCEPTABLE_AS_PROPOSED | none |
| **Encoding of a partially covering attempt (`incomplete`)** | **BLOCKED_ON_NAMED_DECISION** | choose: (a) `incomplete` carries executed outcomes and is coverage-limited — my current rule, and their `NO_EXECUTION_STATES` drops `incomplete`; or (b) such an attempt reports `passed`/`failed` with a non-empty `excludedSessions` — then my `STATUS_PASSED_WITH_EXCLUDED_SESSIONS` rule must be withdrawn. Either is implementable; the two current rules together are not |
| **Workspace toolchain for `packages/analysis`** | **BLOCKED_ON_NAMED_DECISION** | root `engines` `>=24.20.0 <25` versus my only local runtime v25.5.0, plus the `node --test` versus vitest choice |

Both blocked items are contract or toolchain decisions, distinct from the two known pending
implementation fixes (F5, F6). Neither blocks Aditya from continuing; both should be settled
before an adoption dispatch, so the migration is one pass rather than a discovery round.

---

## Case-to-owner mapping

Existing portable cases, by id, mapped to the surface that resolves them and the stage that
refuses them. Pending stays pending: no mock result and no local identity approximation counts
as upstream execution.

```json
[
  { "caseId": "identity.unchecked-runner-image", "resolvedBy": "executedImageMatchesApproved + RunnerJob.runnerImageDigest", "refusalStage": "server, before analysis", "status": "flips to executed once the job is a classification input" },
  { "caseId": "identity.session-order-vs-hash-order", "resolvedBy": "candidateSnapshotHashes(job), element-wise", "refusalStage": "server, before analysis", "status": "flips to executed once the job is a classification input" },
  { "caseId": "coverage.excluded-cannot-clear-broader-failure", "resolvedBy": "decideFailureClearing with included participants", "refusalStage": "server, after analysis proposes a resolve", "status": "pending F6" },
  { "caseId": "reconcile.same-revision-delayed-observation", "resolvedBy": "AttemptOrdering ordinal, checked in the apply transaction", "refusalStage": "server, before analysis", "status": "pending the server attempt-creation component" },
  { "caseId": "identity.changed-snapshot | identity.changed-approved-revision | identity.changed-profile-digest", "resolvedBy": "evidenceCurrency (mine) and executionEvidenceProblems (theirs)", "refusalStage": "both, independently", "status": "executed locally today" },
  { "caseId": "inconsistent.pass-with-nonzero-exit | inconsistent.pre-execution-result", "resolvedBy": "evidenceProblems (mine) and checkOutcomeProblems (theirs)", "refusalStage": "both, independently", "status": "executed locally today" },
  { "caseId": "mixed.failed-candidate-one-pass-one-fail", "resolvedBy": "the asymmetry rule, agreed by both packages", "refusalStage": "none; this case must keep passing", "status": "executed locally today" },
  { "caseId": "trusted-check: runner.image-immutability | runner.containment | runner.execution-provenance | runner.assembly | runner.path-collision-rejection", "resolvedBy": "apps/runner", "refusalStage": "runner, at execution", "status": "pending, owner evidence not accepted here" }
]
```
