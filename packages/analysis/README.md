# @cocurrent/analysis

Deterministic coordination findings and reproducible verification cases (ticket ANA-01).

The package is a pure library. It imports no HTTP, database, Git or Docker module, reads no
clock and touches no filesystem, so it can be exercised before apps/server and apps/runner
exist. Only the tests read files, and only to load the approved example graph, the approved
protocol schema and the committed fixtures.

Its one dependency is `@cocurrent/contracts`, which owns the shared identity, evidence and
clearance contracts. This package defines no second version of them.

## Run

Pinned workspace toolchain: Node 24.20.0, pnpm 10.11.0, TypeScript 5.9.3, Vitest 5.0.0.

```sh
pnpm install          # from the repository root
pnpm build            # tsc -b, builds @cocurrent/contracts first
pnpm typecheck
pnpm lint
pnpm test             # vitest run
```

`node --test` and Node type stripping are no longer the test path. Stripping executes
TypeScript without checking it, so it established nothing about type correctness; the sources
now use `.js` specifiers under `nodenext` and are compiled by the pinned compiler.

## What the shared adoption changed

| Before | Now |
|---|---|
| Local `CheckExecutionEvidence` with an opaque `candidateId` | shared `ExecutionEvidence`: `candidateDigest` (what was verified) and `attemptId` (which execution) never collapse |
| `activeCheckProfileDigest` / `activeRunnerImageDigest` strings | `CandidateInputs.job: RunnerJob` and `approvedProfile: CheckProfile`, both server-resolved; null is a stated gap, never a permission |
| Snapshot hashes compared as a MULTISET, ordering disclosed in `identityGaps` | compared element-wise against `candidateSnapshotHashes(job)`; a reordered record is REFUSED, never reordered under its old identity |
| Runner image compared only if the caller supplied a digest | compared through `executedImageMatchesApproved`; a mutable tag is refused as an identity |
| `ReconcileContext { atRevision, verifiedCheckIds }` | `{ atRevision, clearances, persistedVersions, currentCandidateDigest, currentAttemptId, currentOrdinal }` — clearance is per persisted failure |
| `reconcileFindings` returned `Finding[]` | returns `{ findings, refusedClearances }`, so a refused clearance is visible rather than silent |
| Local canonical encoder (UTF-16 key order) | shared `canonicalJson` (code-point order); `findingId` stays local, and every pinned id is unchanged |
| Coverage folded into `verifiedCheckIds` | `coveredAcceptanceIds` (authoritative) is separate from `observedPassedAcceptanceIds` (real, non-authoritative observations) |

`identityGaps` is now empty on the normal path: the image and ordering gates are enforced
rather than disclosed. What remains unproven is provenance, not identity, and it is reported
through `ANALYSIS_NOT_PROVEN`.

## What it does and what it refuses to claim

Three levels of evidence stay separate, as [docs/VERIFICATION.md](../../docs/VERIFICATION.md) requires.

| Level | Produced from | Category and severity | Claim |
|---|---|---|---|
| Coordination risk | Declared intent and saved paths | `scope` / `context` / `contract`, warning or info | Something needs a human decision |
| Textual assembly | Runner assembly status | `assembly`, blocking | This exact combination cannot be assembled |
| Executed check | Runner check outcome for a current candidate | `test`, blocking | Behaviour actually failed |

`classify()` returns `notProven` with every result, restating what it never asserts:

- a declared scope overlap is a coordination risk, not a proven Git conflict;
- a touched approved contract identifies mapped consumers, not a proven behavioural break;
- an unmapped path is a visible coverage gap, not proof that nothing else is affected;
- only an executed check whose candidate identity matches the current source is behavioural evidence;
- a self-consistent evidence record is not proof that a runner executed it;
- local currency checks a bounded subset of candidate identity, never the whole of it.

## Interface

The signature is the internal module contract frozen in [docs/CONTRACTS.md](../../docs/CONTRACTS.md):

```ts
classify(candidateInputs: CandidateInputs, approvedGraph: ApprovedGraph): AnalysisResult
reconcileFindings(previous: Finding[], current: Finding[], context: ReconcileContext): Finding[]
evidenceCurrency(evidence: CheckExecutionEvidence, context: CurrencyContext): EvidenceCurrency
```

Every input type is a strict subset or direct reuse of an approved wire object in
[specs/protocol.schema.json](../../specs/protocol.schema.json) (`Snapshot`, `Candidate`,
`Intent`, `Finding`) or of the approved requirements graph. No alternative wire payload is
invented. `parseCandidateInputs` and `parseApprovedGraph` validate untrusted input at the
boundary and throw `AnalysisInputError` with a code and the exact location.

`Finding` objects are emitted exactly as `protocol.schema.json#/$defs/Finding` defines them;
`test/wire-compatibility.test.ts` checks produced findings against that definition read from
the schema file itself.

### Input example

```json
{
  "projectId": "example-account",
  "epochId": "epoch-1",
  "activeCheckProfileDigest": "<64 hex characters>",
  "scopes": [
    {
      "sessionId": "s1",
      "taskIds": ["task.ui"],
      "requirementIds": ["req.email"],
      "contractIds": [],
      "plannedPaths": ["apps/frontend/**"],
      "expectedSpecRevision": 3,
      "expectedIntentRevision": 1
    }
  ],
  "snapshots": [
    {
      "sessionId": "s1",
      "epochId": "epoch-1",
      "sequence": 7,
      "specRevision": 3,
      "intentRevision": 1,
      "manifestHash": "<64 hex characters>",
      "files": [{ "path": "apps/frontend/account/form.ts", "operation": "upsert" }]
    }
  ],
  "evidence": []
}
```

Declared and approved paths are exact relative POSIX paths or trailing `/**` subtree
patterns. Anything else (absolute, `..`, backslash, control character, mid-pattern
wildcard) is refused with `UNSAFE_PATH` or `UNSUPPORTED_PATTERN` rather than guessed at.

## What apps/runner must return (for Aditya 2, RUN-01/RUN-02)

Analysis never re-derives candidate identity. It consumes exactly this object:

```json
{
  "candidateId": "c1",
  "epochId": "epoch-1",
  "specRevision": 3,
  "snapshotHashes": ["<manifestHash per included session, in session-ID order>"],
  "checkProfileDigest": "<64 hex characters>",
  "runnerImageDigest": "sha256:...",
  "status": "failed",
  "excludedSessions": [],
  "checks": [
    {
      "checkId": "check.email",
      "acceptanceIds": ["ac.email"],
      "exitCode": 1,
      "result": "failed",
      "evidenceRef": "runner://candidate/c1/check.email/attempt-1"
    }
  ]
}
```

### Currency: is this evidence about the current source?

| Reason | Meaning |
|---|---|
| `EPOCH_MISMATCH` | Produced on another baseline epoch |
| `SPEC_REVISION_MISMATCH` | Produced against another approved revision |
| `PROFILE_DIGEST_MISMATCH` | Another check profile, or no approved profile is active |
| `RUNNER_IMAGE_MISMATCH` | Another runner image, when the approved image digest was supplied |
| `SNAPSHOT_SET_MISMATCH` | The covered manifests are not the current ones (multiset comparison, duplicates preserved) |

Non-current evidence is listed in `ignoredEvidence` with its reason and never produces,
resolves or clears a finding.

**This is a bounded subset of candidate identity, not full identity validation.** The
approved profile's `runnerImageDigest` is compared only when the caller passes
`activeRunnerImageDigest`; `snapshotHashes` are compared as a multiset and the canonical
session-ID ordering of docs/VERIFICATION.md is reported, not enforced. Anything analysis
could not check appears verbatim in `AnalysisResult.identityGaps`. Enforcing complete
identity against the approved profile belongs to the authoritative upstream boundary
(apps/server); see the contract request in the ANA-01 correction report.

### Consistency: may this evidence verify anything?

Shape validation proves the fields have the right types. It does not prove the record
describes a real execution, so `classify` applies an explicit consistency matrix before
trusting any outcome. Parsing data is not proof that a runner executed it: trusted
execution provenance stays with the server and the runner.

| Candidate status | Authority | Completed check outcomes | May verify a check |
|---|---|---|---|
| `passed`, `failed` | authoritative | required and trusted | yes, when no session is excluded |
| `incomplete` | authoritative | trusted for the sessions that ran | no: coverage is a strict subset |
| `queued`, `assembling`, `setup_required`, `conflict` | pre-execution | forbidden; only `not_run` may appear | no |
| `checking`, `cancelled`, `superseded` | non-final | ignored; the attempt has no final result | no |

| Check result | Required exit code |
|---|---|
| `passed` | exactly 0 |
| `failed` | non-zero, or null for a killed or timed-out check |
| `not_run` | null |

A record that breaks any rule is listed in `rejectedEvidence` with code
`INCONSISTENT_EVIDENCE` and raises one blocking `coverage` finding naming the exact codes.
None of its outcomes are used: it verifies nothing and resolves nothing. A candidate that
is merely not final is rejected with `NON_FINAL_STATUS`, and one that excluded an expected
participant with `COVERAGE_LIMITED` — a pass over a strict subset cannot clear a failure
observed over a wider set merely because the check id matches, and the current input
carries no attempt or coverage identity that could prove one set contains another.

`verificationEligibility()` and `assertConsistentEvidence()` are exported so a strict
caller (for example apps/server before persisting a runner report) can refuse a
contradictory record at its own ingress with an actionable `AnalysisInputError` instead of
receiving a diagnostic later.

`verifiedCheckIds` therefore contains a check id only when the evidence is current,
self-consistent, from a completed attempt (`passed` or `failed`), excludes no expected
session, and the outcome is `passed` with exit 0.

### Ordering inside one approved revision

`reconcileFindings` applies revision freshness before any same-identifier replacement and
before any state transition, so an older observation can neither replace, resolve nor
downgrade a newer record. `atRevision` orders observations **across** approved revisions
only; it cannot order two observations inside one revision, and this package invents no
wall-clock timestamp for that. Until an explicit ordering token is agreed through the
contract process, apps/server must serialise reconciliation per project and discard an
obsolete call rather than applying it out of order.

## Fixture contract (for Aditya 2 and Aayush)

[fixtures/account](fixtures/account) is a paired producer/consumer case for the approved
contract `ctr.email` of [specs/examples/requirements.json](../../specs/examples/requirements.json).

| File | Role |
|---|---|
| `contract.ts` | Trusted assertion; separate from both implementations, mirroring the trusted acceptance harness |
| `producer-compatible.ts` | Account API answering `{userId, email}` |
| `producer-missing-email.ts` | Account API omitting the required `email` field |
| `consumer.ts` | Account UI that reads `email` and fails loudly when it is absent |
| `check.ts` | Runs the trusted assertion and the real consumer, returning a protocol `CheckOutcome` |
| `expectations.json` | The expected outcome of each case, asserted by the tests |

The producer and the consumer are different files, so a textual assembly of both edits is
clean while the approved contract is broken: this is the shape of gate G11 in
[docs/TEST-PLAN.md](../../docs/TEST-PLAN.md). `check.ts` runs in process. It is not the
product runner: no private Git assembly, no container, no image digest and no isolation
limits are involved. apps/runner must reproduce the same pass/fail decision by executing
the mapped `account-integration` profile against the same sources inside its image, and the
`expectations.json` values are the contract for that comparison.

## Interface conformance pack (for FND-01)

`fixtures/conformance/` is a portable JSON corpus of 16 cases: `index.json` plus one file per
case. It carries, per case, the classification this package executes today (`expectedLocal`,
asserted by `test/conformance.test.ts` on every run) and the behaviour that is still required
but not implemented and not executed by this package, and for which no owner integration
evidence has been accepted here (`upstreamGate`, `status: "pending"`, never mocked). Consumers read
the JSON directly: no import of the analysis test helpers, no dependency, no machine-specific
path, no credential. See `fixtures/conformance/README.md` for the case table.

### Who owns which input

| Input or decision | Owner | Where it is decided | State for analysis |
|---|---|---|---|
| Authenticating the source and the session that sent it | Aditya | apps/server device credential, project and session membership | Absent here. Analysis authenticates nothing and treats every id as an untrusted selector. |
| Capturing a worktree overlay and its `manifestHash` | Aditya Jee | apps/companion | Consumed as `SnapshotSummary`, a strict subset of protocol `Snapshot`. |
| Resolving candidate identity (epoch, ordered snapshots, spec revision, profile digest, image digest, policy version) | Aditya with Aditya 2 | apps/server against the approved profile | **Partly checked, never complete.** Analysis compares epoch, revision, profile digest, the manifest multiset, and the image only when `activeRunnerImageDigest` is supplied. Anything unchecked is listed in `identityGaps`. |
| Approving the check profile (image digest, argv, limits, acceptance mapping) | Project lead through apps/server | specs/check-profile.schema.json | Analysis reads only the digest it is given; it never approves or resolves a profile. |
| Resolving and pinning the runner image | Aditya 2 | apps/runner build and the approved profile | Compared only when supplied; otherwise disclosed as a gap. |
| Mapping a check to its acceptance records | Aayush (approved graph) and the approved profile | `verified_by` edges plus `commands[].acceptanceIds` | Analysis unions the graph edges with the ids the report echoes. The **authoritative** mapping should be graph plus approved profile, not the runner echo; that needs the shared boundary. |
| Validating per-check result consistency (status, result, exit code) | Priyanshu | packages/analysis `src/consistency.ts` | **Implemented and executed**, exported as `evidenceProblems`, `verificationEligibility`, `assertConsistentEvidence`. |
| Proving a runner really executed a report (trusted provenance) | Aditya 2 with Aditya | apps/runner and apps/server | Absent here and not claimed. Parsing data is not proof of execution. |
| Ordering two observations inside one approved revision | Aditya | apps/server scheduling | Absent field. Analysis orders across revisions only; the server must serialise and discard obsolete calls. |
| Deciding whether coverage lets a pass resolve a finding | Priyanshu, given a coverage identity | packages/analysis `reconcileFindings` | Decision implemented; the **inputs** are missing, so a coverage-limited pass stays non-resolving. |
| Emitting findings on the wire | Priyanshu | `protocol.schema.json#/$defs/Finding` | Public wire object, emitted exactly. |

### How this API would consume an accepted shared boundary

If FND-01 freezes the shared module interfaces, analysis changes in exactly three places and
keeps `classify(candidateInputs, approvedGraph)`:

1. `src/types.ts` stops declaring local views and imports the shared ones. Required exports:
   `Finding`, `Snapshot`, `Candidate`, `Intent` (already approved), plus a shared
   `CheckExecutionEvidence` and `CheckOutcome`, and the runtime validators for each.
   `src/input.ts` then delegates shape validation instead of hand-rolling it, and keeps the
   result-consistency layer, which is analysis-owned.
2. `CurrencyContext` gains the approved-profile record (image digest and the ordered
   session-id to manifest-hash pairs) so `evidenceCurrency` can check identity instead of
   reporting a gap. Every `identityGaps` string that disappears must be replaced by a real
   comparison, not by silence.
3. `ReconcileContext` gains the observation ordering token, after which
   `reconcile.same-revision-delayed-observation` stops being upstream-gated and becomes an
   executed expectation.

The corpus is the acceptance evidence for that migration: the same `expectedLocal` values
must still hold, and each `pending` gate should flip to an executed expectation only when a
real implementation lands and its evidence is accepted, never on the strength of a mock or of
an unseen branch.

`fixtures/manifest-identity/` carries a second, single-purpose vector: two complete manifest
pre-images with identical `files` and different `sessionId`, their two literal digests, and a
negative control. `test/manifest-identity.test.ts` executes it with the package canonical
hashing and with an independent reference calculation. It is a hashing reference check, not a
product admission test: this package implements no snapshot admission and no ingress manifest
verification.

### Fields that were absent or conflicting, and how they resolved

- **Resolved by adoption:** the shared `ExecutionEvidence` definition, `attemptId`, the
  approved runner image digest as a classification input, and the session-ordered snapshot
  sequence are all present now and all enforced. The included session-id set that proves
  coverage containment arrives as `ResolvedFailureSelection` inside the shared clearance
  decision, and the observation ordering token arrives as the server-assigned `AttemptOrdering`
  ordinal. The four conformance gates that tracked these are closed and executed.
- **Still absent, still not emitted:** optional `Finding.sessionIds` remains unapproved, so
  sessions continue to be named in `summary` only. No public `Finding` field was added by this
  adoption, including for clearance: the clearance record is internal server-resolved metadata.
- **Found during adoption, fixed here:** the approved
  `protocol.schema.json#/$defs/Finding.candidateId` pattern requires an identifier that starts
  with a letter, so a raw 64-hex candidate digest is not a legal value for it. `candidateRef`
  writes `candidate.<digest>`, which stays inside the pattern and the 96-character bound and
  leaves finding identity untouched. No schema change is requested.
- **Withdrawn (was reported as conflicting):** an earlier revision of this note claimed that
  `Candidate.snapshotHashes` being `uniqueItems: true` conflicts with two participants holding
  identical overlays, and proposed dropping `uniqueItems`. **That request is withdrawn; it was
  wrong.** docs/SNAPSHOTS.md hashes the whole canonical manifest excluding only `manifestHash`,
  and that pre-image includes `sessionId` along with `projectId`, `epochId`, `baseCommit`,
  `sequence`, `specRevision`, `intentRevision` and `files`. Two different sessions therefore
  produce different manifest hashes even when their `files` arrays and blob contents are
  identical, so such a candidate is perfectly expressible under `uniqueItems`. Equal hashes
  from distinct sessions would be a SHA-256 collision, not ordinary duplicate-overlay
  behaviour. `fixtures/manifest-identity/` carries the executed vector proving it.
- **Ordering, restated correctly:** `uniqueItems` does not turn a JSON array into an unordered
  set. The schema constrains uniqueness and docs/VERIFICATION.md adds the session-ID ordering
  rule; the two constraints are compatible and no schema change is requested. The gap that used
  to remain in *this package* — a multiset comparison that did not enforce that ordering — is
  now closed: `evidenceCurrency` compares element-wise against the shared
  `candidateSnapshotHashes(job)` and refuses a reordered record.

## Trusted-check tampering fixtures

`fixtures/trusted-check/` answers one specific question with real child processes: if a candidate
breaks `ctr.email` and then changes its own package scripts or its own tests to report success,
does the separately selected trusted check still detect the broken contract? Ten committed
candidate roots (compatible, missing-email, script tampered, candidate assertion shadowed,
candidate-written fake result, a restored-contract control, and four acceptance negative controls
that satisfy every response field rule while breaking the approved acceptance) are driven by
`test/trusted-check.test.ts`, which chooses `process.execPath` plus an argument array and passes
the candidate root explicitly to `harness/run-check.mjs`.

The trusted authority is `fixtures/account/scenario.ts`, one definition of the approved
acceptance `ac.email` shared by that entry point and the in-process `fixtures/account/check.ts`.
It binds each half of the approved sentence to a required response path and a trusted literal
expected rendered result. `fixtures/account/contract.ts` is a response **shape** validator only
and is one step of the scenario. Every executable trusted source is hashed before and after each
case and asserted unchanged.

Observed exits: the tampered candidates' own scripts exit 0 while the trusted check still exits 1
with `CONTRACT_FIELD_MISSING:email`, and the restored-contract case exits 0 with the tampering
still present. `fixtures/trusted-check/README.md` documents the entry point, candidate root
argument, required runtime, mapping, digest recipe and the steps a runner would follow, and
`index.json` keeps the pending runner, container and provenance gates explicit. These fixtures
prove local behaviour and entry-point selection only: an out-of-tree local file is not a sandbox.

## Deliberate limits of this milestone

- No TypeScript compiler analysis of candidate source; that is a later ANA checkpoint and
  needs the FND-01 toolchain. Node type stripping executes TypeScript, it does not check it.
- The trusted-harness tampering cases exist here as **fixtures only** (see above). Image
  immutability, containment of arbitrary code, execution provenance and private Git assembly
  belong with RUN-02 and a real runner image, and stay pending.
- No integrated runner or server test; nothing here proves the product pipeline.
- Complete candidate identity validation and trusted execution provenance are upstream
  responsibilities, reported through `identityGaps` rather than silently assumed.
- No proof that a coverage-limited pass covers a prior failure's participant set; such
  evidence stays non-resolving until an attempt/coverage identity is agreed.
- Path patterns beyond an exact path and a trailing `/**` subtree are refused rather than
  supported.
- No JSON Schema engine: wire compatibility is checked structurally against the approved
  `Finding` definition, while full Ajv validation is Aditya's FND-01 deliverable.

## Provisional decisions awaiting review

- `package.json` here is dependency-free and provisional; FND-01 owns workspace wiring,
  the package name and the script names. Target runtime is Node 24.20.0; the library needs
  only the built-in test runner and TypeScript execution.
- Findings name the sessions involved in their `summary` only, because the approved
  `Finding` object has no session field and this package must not invent one. The request
  for an optional `sessionIds` array remains unapproved.
- `CandidateInputs.activeRunnerImageDigest` and `AnalysisResult.rejectedEvidence` /
  `identityGaps` are local provisional fields of this package, not shared wire objects.
  The corresponding shared-schema request is in the ANA-01 correction report.
