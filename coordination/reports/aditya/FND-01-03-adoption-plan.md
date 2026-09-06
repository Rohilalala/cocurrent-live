# FND-01 shared-interface adoption plan (proposed) — revision 4

From: aditya (FND-01, branch `agent/aditya/w0`) · To: Coordinator 1, cc Coordinator 2
Revision 4, for the FND-01-08 graph-content identity and per-persisted-failure clearance
work. Revisions 1-3 are superseded. One consuming type and one decision gate changed in this
round; see **Breaking changes** below before adapting any caller.

**Pinned dependency SHA.** The two graph conformance inputs under
`packages/contracts/test/fixtures/graphs/` are byte-identical copies of Aayush's
`fixtures/graphs/impact-base.json` and `fixtures/graphs/hash-vector-populated.json` at
`87c0c0479987dce1ccbd2e67bd4a14ef005e478f`, obtained by read-only `git fetch`/`git show`.
Their own sha256 values and the reason his test-only reference implementation was **not**
copied are recorded in `PROVENANCE.md` beside them. No peer branch was merged.

**Status: PROPOSED. Nothing is approved, frozen, or safe to adopt yet.** No consumer manifest
was edited and no peer source was imported or merged. Adoption requires a coordinator
dependency dispatch per package.

Peer checkpoints read **read-only** for this revision, fetched into `refs/remotes/peer-review/*`
(no merge, no reset):

| Package | Accepted checkpoint | Implementation |
|---|---|---|
| `packages/context` (Aayush) | `89df9badb5410cf02432149727d17703a38da9ea` | `6c4e17d` |
| `packages/analysis` (Priyanshu) | `c8cf2db98a77ee805653b2a69da34942e7e9961b` | `2371c6c`, earlier accepted `9542388e` |

Priyanshu's I1 correction is accepted at `d23fc9cf2ebff9afddbb776a84da81a61e467aee` /
`4c1ee857262cd514a3713d7b69d47469d847b8e9`; he is preparing isolated trusted-check fixtures.
Aayush's later impact checkpoint has separate corrections pending, so accepted context remains
`6c4e17d` / `89df9ba`. **Neither has adopted these provisional interfaces.** Runner, adapters
and companion review stays with Coordinator 2 — Aditya 3 executes the companion
assignment on the existing `agent/aditya-jee/w0` branch and report identity, and **no
`aditya-3` enum entry is being added**.

---

## What is on offer

`@cocurrent/contracts` (private workspace package, `workspace:*`), ESM, `moduleResolution:
nodenext`, built with `tsc -b` to `dist/` with declarations. Consumers import from the
package root; deep imports into `dist/` are not supported.

| Export | Module | Purpose |
|---|---|---|
| `ApprovedSpecRef`, `ProposalRef`, `approvedRefProblems` | `boundaries` | Approved revision ≠ proposal `baseRevision` |
| `DomainContextBundle`, `ServerResolvedSession`, `toWireContextBundle`, `WireProjection` | `boundaries` | Projection that **refuses** rather than relabels |
| `CanStartInputs`, `decideCanStart` | `boundaries` | `blocked === false` is necessary, not sufficient |
| `RunnerJob`, `runnerJobProblems`, `snapshotAgreesWithJob`, `snapshotSelectionProblems` | `runnerjob` | Server-resolved job; per-snapshot **and** whole-selection checks |
| `candidatePreImage`, `candidateDigest`, `candidateSnapshotHashes`, `orderParticipants` | `runnerjob` | Candidate identity, ordered by session ID |
| `CheckProfile`, `checkProfilePreImage`, `checkProfileDigest` | `runnerjob` | Approved profile identity |
| `IMAGE_DIGEST_PATTERN`, `ImageIdentityKind`, `IMAGE_IDENTITY_KINDS`, `PILOT_IMAGE_IDENTITY_KIND` | `runnerjob` | Image identity policy |
| `approvedProfileProblems`, `approvedAcceptanceIds` | `evidence` | Runtime check of the approved profile; the profile IS the authority |
| `ApprovedCheckMapping`, `approvedMappingFromProfile` | `evidence` | Derivation helper for display/tests — **not** authority |
| `ExecutionEvidence`, `executionEvidenceProblems`, `checkOutcomeProblems`, `acceptanceCoverage` | `evidence` | A label is not a result; coverage is profile-scoped unless given a universe |
| `compareSourcePosition`, `SourcePositionRelation` | `evidence` | **Partial** relation only |
| `decideFailureClearing`, `ExistingFailure`, `ResolvedFailureSelection`, `AttemptOrdering` | `evidence` | Checked clearing decision with participant containment |
| `graphContentPreImage`, `graphContentHash`, `graphContentProblems`, `GraphContentError` | `graph` | Approved graph content identity, v1 |
| `RequirementsGraph`, `GraphNode`, `GraphEdge`, `GraphSource`, `GraphOpenQuestion`, `GraphAssumption`, `GraphNodeDetails` | `graph` | Structural types mirroring `specs/requirements.schema.json` |
| `GRAPH_CONTENT_EXCLUDED_FIELD`, `GRAPH_SET_FIELDS` | `graph` | The one excluded field; the seven arrays with set semantics |
| `validateRequirementsGraph` | `validate` | Ajv check of the requirements schema, strict, no coercion |
| `matchFailureClearances`, `failureClearanceCaseProblems` | `clearance` | Per-persisted-failure decisions, one record per failure |
| `PersistedFailureIdentity`, `FailureClearanceCase`, `ClearanceRecord`, `ClearanceMatch`, `ClearanceMatchInputs` | `clearance` | Clearance binding types |
| `isOrdinal` | `evidence` | Server-assigned ordinals are positive safe integers |
| `GOLDEN_*`, `ACCEPTED_SNAPSHOT_MANIFEST_DIGEST`, `GOLDEN_VECTOR_SCOPE` | `fixtures` | Literal vectors, independently computed |
| `GOLDEN_GRAPH_IMPACT_BASE_BYTES/_DIGEST`, `GOLDEN_GRAPH_POPULATED_BYTES/_DIGEST`, `GOLDEN_GRAPH_UTF16_MISORDER_DIGEST` | `fixtures` | Graph vectors, including the UTF-16 negative control |
| `manifestHash`, `signManifest`, `assertCanonicalManifest`, `comparePaths`, `SNAPSHOT_FIXTURE` | `snapshot` | Accepted in milestone 1 |

Everything is pure: no I/O, no clock, no database, no network. Each function documents what
it assumes the server already authenticated or resolved; none of them authenticate anything.

### Breaking changes since revision 1 — adapt callers honestly

| Before | After |
|---|---|
| `toWireContextBundle(...) → object` | `→ WireProjection` union; unwrap `.ok` |
| `executionEvidenceProblems(e, job, string[])` | `(e, job, ApprovedCheckMapping)` |
| `acceptanceCoverage(e, string[]) → {covered,uncovered}` | `(e, job, mapping) → CoverageResult` union |
| `evidenceCurrency(a, b)` | renamed `compareSourcePosition`, return values renamed |
| `mayClearFailure(...) → boolean` | **removed**; use `decideFailureClearing` |
| `executionEvidenceProblems(e, job, ApprovedCheckMapping)` | `(e, job, CheckProfile)` — **revision 3** |
| `acceptanceCoverage(e, job, ApprovedCheckMapping)` | `(e, job, CheckProfile, allRequiredAcceptanceIds?)`; result gains `scope` and `unmapped` — **revision 3** |
| `decideFailureClearing({... mapping ...})` | `{... profile, failureSelection ...}` — **revision 3** |
| `DomainContextBundle` | gained `prerequisiteTaskIds`, `contractBoundaries`, `renderedBytes`, `budgetBytes`; `blockedReasons[].ids` |
| `CanStartInputs` | gained `satisfiedPrerequisiteTaskIds`, `ambiguousTaskIds`, `scopeEligibility` |
| `ResolvedSnapshotIdentity` | gained `specRevision`, `intentRevision` |
| `GOLDEN_RUNNER_JOB.checkProfileDigest` | now the real `GOLDEN_PROFILE_DIGEST`, so candidate text/digest literals changed |
| `ResolvedFailureSelection` | gained required `attemptId` — **revision 4** |
| `decideFailureClearing` refused every non-`passed` status | now accepts any authoritative status; a complete `failed` candidate may clear a failure it fully re-proves. `NOT_A_PASS` is replaced by `NOT_AN_AUTHORITATIVE_OUTCOME` — **revision 4** |
| `decideFailureClearing` ordinals | must be **positive** safe integers; `0` and negatives now yield `MISSING_ORDERING` — **revision 4** |
| `decideFailureClearing` reasons | new `ACCEPTANCE_NOT_FULLY_REPROVEN` — **revision 4** |

`mayClearFailure` was removed rather than commented, because it returned `true` for evidence
whose own validator rejected it and for evidence describing a different candidate.

**Revision 3 removes `ApprovedCheckMapping` as an accepted authority.** Revision 2 claimed a
caller "cannot pair an unrelated mapping object with a matching digest string". That was
false: the caller supplied both the content and the string, so cloning a genuine mapping,
rewriting its `acceptanceIds` and leaving `checkProfileDigest` untouched produced coverage for
an invented criterion. The consuming functions now take the approved `CheckProfile` and
recompute its digest, so altered content cannot retain the job's digest, and a raw mapping is
refused at runtime with `NOT_AN_APPROVED_PROFILE`. `approvedMappingFromProfile` remains as a
derivation helper only. The profile must come from server approval storage — hashing a
participant-supplied document does not approve it, and no helper here can tell the difference.

**Coverage is profile-scoped by default.** An empty `uncovered` means every criterion the
profile mentions was covered; it does **not** mean the project has no uncovered criteria, since
the approved graph may require criteria the profile never maps. Pass
`allRequiredAcceptanceIds` for a project-scoped answer, where those gaps appear in `unmapped`.
Do not report a project as fully covered from a profile-scoped result.

**`decideFailureClearing` now requires `failureSelection`**, the failing candidate's actual
resolved participant identities read back from trusted storage and bound to
`existingFailure.candidateDigest`. Revision 2 compared only `excludedSessions` arrays, which
proves nothing about the universe: a two-participant failure was cleared by a one-participant
pass with both arrays empty. Session identities are compared, **not** snapshot hashes — a
repaired source is expected to hash differently, and requiring equality would make it
impossible for any fix to clear anything. A `null` selection is a visible gap
(`MISSING_FAILURE_SELECTION`), never an assumed empty set.

**Revision 4 adds graph content identity.** `graphContentHash(graph)` is the lowercase SHA-256
over the shared canonical JSON of the normalized content; `graphContentPreImage(graph)` returns
that text. Both accept `unknown` and refuse rather than hash: the requirements schema is
validated first, malformed scalar Unicode is refused **before** sorting, and duplicate record
IDs and duplicate `(from,type,to)` edge triples are refused because `uniqueItems` compares whole
objects. `graphContentProblems(graph)` is the non-throwing form. Only the top-level
`baseRevision` is excluded, and it is deleted from a copy rather than the survivors being listed,
so a field added to `specs/requirements.schema.json` later still reaches the digest instead of
being silently dropped. Exactly the seven arrays in `GRAPH_SET_FIELDS` are sorted; every other
array keeps its declared order. All comparison is by Unicode code point. **Hashability is not
approval**: `graphHash` never replaces `proposalHash` or a concurrency check, and identical
content can recur at different approved revisions.

**Revision 4 makes clearance per persisted failure.** `matchFailureClearances` runs
`decideFailureClearing` once per supplied `FailureClearanceCase` and returns one
`ClearanceRecord` per case — cleared or not, with every refusal reason attached — plus the
`approved` subset. It is not a second clearance algorithm. Each case binds the failure's
`findingId` **and** `version`, the version currently persisted, the previous candidate and
attempt, and its resolved selection. `ResolvedFailureSelection` now also binds `attemptId`,
because a retry of the same candidate produces the same `candidateDigest`. A record whose
persisted version moved is refused with `FAILURE_VERSION_CHANGED`.

`matchFailureClearances` validates its **whole** input before dereferencing anything: every case
row, the job (`runnerJobProblems`), the approved profile (`approvedProfileProblems`), the
evidence, the ordering and both source positions. It returns `ok: false` with typed problems —
`NOT_A_CLEARANCE_MATCH`, `BAD_CLEARANCE_CASES`, `NOT_A_CLEARANCE_CASE`, `DUPLICATE_FAILURE_CASE`,
`BAD_EVIDENCE`, `MISSING_ORDERING`, `BAD_SOURCE_POSITION` and the job/profile codes — and computes
no candidate digest and no decision until the boundary passes. A refused result carries **no**
`records` and no `approved` array at all. Case rows are walked by index, so a sparse array is
refused rather than silently skipped. The parameter stays typed as `ClearanceMatchInputs` for
caller ergonomics; the body trusts nothing about that annotation.

**The complete-failed policy is decided, not open.** A current complete `failed` candidate MAY
clear a specific fully re-proven old failure while an unrelated failure remains, per the
coordinator. Do not relitigate it; the stronger acceptance, participant and attempt gates stay.

**Local versus server authority, stated plainly.** Everything in this package is a local pure
computation over facts the server has already resolved. The server owns: resolving the approved
profile and graph from approval storage, resolving each failure's persisted row and version,
assigning and re-reading attempt ordinals, authenticating the runner, and the apply transaction
that re-checks the current source, the current attempt and each failure's version before
writing. `failureClearanceCaseProblems` validates row shape at runtime because these rows cross
a serialization boundary; it authenticates nothing. Scope-only risk reconciliation keeps its own
server observation currency and must **not** be routed through the matcher, which would require
inventing a runner attempt that never happened.

---

## Path-by-path adoption

Common steps for every package, done by that package's owner under a dependency dispatch:

1. Add `"@cocurrent/contracts": "workspace:*"` to **your own** `package.json` dependencies.
2. In your `tsconfig.json` set `"composite": true` and add
   `"references": [{ "path": "../contracts" }]` (adjust the relative path).
3. Send me a one-line request to add `{ "path": "./packages/<name>" }` to the **root**
   `tsconfig.json`. Root manifests, the root tsconfig and `pnpm-lock.yaml` stay mine;
   your package manifest stays yours.
4. Never borrow another worktree's `node_modules`, and never merge a foreign branch.

### `packages/context` — Aayush, via Coordinator 1

Your accepted `6c4e17d` uses `.ts` extension imports and its own `canonical.ts`.

1. Delete `packages/context/src/canonical.ts`; import `canonicalJson`/`canonicalHash` from
   `@cocurrent/contracts`. Two canonicalizers cannot be kept in agreement by review.
2. **Keep** `prerequisiteTaskIds`, `contractBoundaries`, `renderedBytes`, `budgetBytes` and
   structured `blockedReasons` with IDs. My `DomainContextBundle` now carries all of them —
   revision 1 wrongly implied they could be dropped because the wire object omits them. They
   are domain results the server needs, and `decideCanStart` consumes `prerequisiteTaskIds`.
3. Do **not** add `projectId`, `sessionId`, `intentRevision` or `eventCursor`; the server
   supplies those to `toWireContextBundle`.
4. Do **not** return `canStart`. Your own comment already says `blocked` is not `canStart`,
   and that is exactly right.
5. **Signature, per the coordinator graph-identity decision:**
   `buildContext(graph, approvedRef, intent, limits)`. `bundle.revision` and its hash input use
   `approvedRef.specRevision`, **never** `graph.baseRevision`. A malformed approved reference is
   a **typed input error** refused before a normal `DomainContextBundle` is constructed — a
   missing or unsafe revision must not be replaced by a made-up `0` or by the proposal's
   `baseRevision` merely to satisfy the bundle shape; the server translates that to
   `INVALID_INPUT`, and no new public error enum is needed. A **valid** reference with a
   `PROJECT_MISMATCH` or `GRAPH_HASH_MISMATCH` stays a blocked bundle, blocked **before** any
   graph text is rendered. `toWireContextBundle` still refuses rather than relabelling cached
   text.
6. Delete your local graph hasher; use `graphContentHash`. **You own the selector migration.**
   Impact and preview analysis must keep inspecting unapproved old/new proposals without
   inventing an `ApprovedSpecRef`: share the private selection routine between the validated
   public `buildContext` entry and `computeImpact`, keep that internal path explicitly
   non-authoritative, do not call the approved wrapper with a locally fabricated approved
   reference, and do not let this become a second selection implementation.
7. Your `graph-hash-reference.ts` stays test-only and stays in your package. It was deliberately
   not copied into contracts: a second normalizer shipped for consumption is what the decision
   exists to prevent, and copying it would also destroy its value as independent evidence.
8. `Intent`: yours has optional fields; the wire `Intent` requires all seven. The server
   validates the wire object and projects down; you need no change.

### `packages/analysis` — Priyanshu, via Coordinator 1

**Your safeguards are more complete than mine in the areas they overlap. Keep them.**
Revision 1 told you to replace `CheckExecutionEvidence` and your freshness logic wholesale;
that instruction is withdrawn.

1. Delete `packages/analysis/src/canonical.ts`; import the shared canonicalizer. This is the
   one clear duplication.
2. **Keep** `evidenceProblems`, `evidenceAuthority`, `verificationEligibility`,
   `assertConsistentEvidence`, `evidenceCurrency`, `ignoredEvidence` and `reconcileFindings`,
   including the `COVERAGE_LIMITED` and `NON_FINAL_STATUS` outcomes and the same-revision
   ordering limitation you documented. `ANALYSIS_NOT_PROVEN` should stay as written.
3. Your `verificationEligibility` says the input "carries no attempt or coverage identity
   that could prove one set contains another, so such evidence stays non-resolving". That is
   exactly the gap `decideFailureClearing` fills, and revision 3 finally closes it properly:
   it takes the `ExistingFailure`, the **resolved `failureSelection`** bound to that failure's
   candidate digest, and a server-assigned `AttemptOrdering`, then refuses on `STALE_ATTEMPT`,
   `COVERAGE_TOO_NARROW`, `PARTICIPANTS_DROPPED`, `FAILURE_SELECTION_UNBOUND` or
   `MISSING_FAILURE_SELECTION`. Adopt it as the **caller-supplied decision layer above** your
   eligibility check, not as a replacement. Your I1 correction is accepted at `d23fc9cf` /
   `4c1ee857`; nothing here asks you to change it.
4. **Clearance is now per persisted failure.** Call `matchFailureClearances` with one
   `FailureClearanceCase` per persisted failure and consume only `approved`. Do not pass a
   `clearedCheckIds` list anywhere: two failures naming the same check get two independent
   decisions, because their previous selections, previous attempts and record versions differ.
   Note two behaviour changes: a **complete** `failed` candidate may now clear a failure it
   fully re-proves while still failing other checks of its own (the candidate stays failed),
   and a criterion is only re-proven when **every** approved check backing it passed in this
   attempt — `covered` alone is not enough, which is why `ACCEPTANCE_NOT_FULLY_REPROVEN` exists.
   `observedPassedAcceptanceIds` stays separate from authoritative `covered`; a `failed`/null
   termination means interrupted execution and never a semantic assertion pass. Keep your
   `COVERAGE_LIMITED` gate; incomplete, excluded-participant, superseded, cancelled and
   checking records still clear nothing.
5. `compareSourcePosition` is a low-level partial relation. Do **not** substitute it for your
   `evidenceCurrency`, which checks epoch, revision, profile and snapshot-set identity.
6. Your local `Finding` reproduces the wire `Finding` exactly; no change, and I have not
   touched that shape. **No public `Finding` field is added** — the clearance binding lives in
   internal server metadata.
7. Optional: derive coverage from `approvedMappingFromProfile(profile)` so an echoed
   acceptance ID cannot earn coverage.
8. Your latest conformance checkpoint has a documentation/fixture correction pending for a
   false duplicate-manifest claim. Note that the manifest pre-image contains `sessionId` and
   `sequence`, so identical files in two sessions do **not** produce equal manifest hashes —
   I had the mirror-image error in my own comments and corrected it in this round.

### `apps/runner` — Aditya 2, via Coordinator 2

1. `RunnerJob` answers J1 and **stays an internal server-to-runner boundary** (coordinator
   decision). Internal is not validation-free: `runnerJobProblems` now accepts `unknown` and
   validates shape at runtime, because a TypeScript annotation is not a check once the job
   crosses a queue or process boundary.
2. J2 answered. **The golden candidate digest changed to
   `6411cf451572cf4a756506fc813b7ee4627f361bdddd059de2c8d23e211882b9`** because the fixture
   now references the real profile digest. Adopt `candidatePreImage`/`candidateDigest` and
   delete the local encoder; do not reconcile the two by hand.
3. J3 answered: `checkProfileDigest` covers image, fixture, commands and limits;
   `commands`/`argv` order-preserving, `acceptanceIds` sorted.
4. J4, corrected: an index digest is **immutable, not mutable** — it simply needs platform
   resolution. Pilot policy pins a per-platform `registry-manifest`, with the platform
   explicit in the approved execution configuration. `registry-index` and `local-config` are
   rejected as job identities with `UNRESOLVED_IMAGE_IDENTITY`. `docker image ls --digests`
   shows the repository digest in its own column, separate from IMAGE ID; those are different
   values. Establishing that a given index, manifest and local config correspond is **your
   runtime evidence to produce** — comparing similarly shaped strings proves nothing.
5. Use `snapshotSelectionProblems(job, resolved[])` before any Git write. A per-snapshot
   predicate cannot notice a **missing** snapshot; this checks exact count, session membership
   and hash membership. `snapshotAgreesWithJob` now also compares `specRevision`.
6. Full `Snapshot` schema, hash, path and eligibility checks remain **separate mandatory
   prerequisites**; the identity helper does not replace them.
7. `GOLDEN_VECTOR_SCOPE` records that the `f000…`/`0000…` hashes are ordering probes only and
   prove nothing about manifest admission or blob provenance.

### `packages/adapters` — Satyam, via Coordinator 2

1. Use `validateOperationInput`/`validateOperationResult`, `OPERATIONS`, `commandFor`,
   `commandForMcpTool` rather than a local command table.
2. `specs/openapi.json` documents the status mapping the server actually implements,
   including parser 400/413/415. **Key off `error.code`, not the HTTP status.**
3. On a parser failure the operation discriminator is preserved from the trusted route while
   `requestId` is `"unknown"`, so a typed client can still parse the reply.

### `apps/companion` — Aditya 3 on `agent/aditya-jee/w0`, via Coordinator 2

1. `ACCEPTED_SNAPSHOT_MANIFEST_DIGEST` is pinned as an independent literal.
2. Hash checking and path ordering do **not** replace full schema validation or
   capture-eligibility checks; identity is not admission.
3. `limitations` / deletion-`mode` remain **unadopted**, pending one complete proposal with
   lead approval. If `limitations` becomes required it enters the manifest hash.

---

## Open decisions and pending gates

Decided by the coordinator in this round, recorded here so consumers do not relitigate:
`RunnerJob` stays internal; the pilot pins a per-platform registry manifest; attempts stay
internal and separate from candidate identity; the public image-schema tightening remains a
coordinated migration proposal, so `check-profile.schema.json` and `Candidate.runnerImageDigest`
still carry `minLength: 1` — **the looser public schema does not enforce immutable identity**,
only the internal validator does.

Still open, and none of them blocks this checkpoint:

**Resolved this round, recorded as the agreed owner boundary:**

- **Per-session intent currency is server-owned.** The server checks each persisted
  snapshot's `intentRevision` against that session's current intent when it selects
  participants. The runner preserves the selected facts and never invents one global
  `intentRevision`; the job deliberately has no such field.
- **Attempt ordinals are server-assigned**, monotonic within a project, allocated in the
  attempt-creation transaction *before* dispatch. On result application the server resolves
  the persisted attempt, the current ordering and the failure data atomically, so a stale read
  cannot clear a newer observation. No wall clock, and no runner-supplied ordinal, is
  authority. Only the pure inputs are defined here; the persistence and transactions are later
  server work.

**Resolved in revision 4 by coordinator decision:**

- **Graph content identity is fixed at version 1.** Changing the policy later requires an
  explicit compatibility decision, never silent digest drift.
- **`buildContext(graph, approvedRef, intent, limits)`** is the adopted argument order. What
  remains is Aayush's migration, not the signature question.

**Still open:**

1. **Owner acceptance of these exports.** Aayush has not adopted `graphContentHash` or the new
   `buildContext` order, and Priyanshu has not adopted `matchFailureClearances`. Both remain
   owner-review gates; nothing in this round edits either package.
2. Whether `Candidate` ever needs a visible attempt identity. Not proposed.
3. **Execution provenance is not implemented and is not simulated.** `decideFailureClearing`
   decides current-evidence bookkeeping; nothing here attests that the approved image ran or
   that a runner report is honest. That attestation is upstream and pending.
4. The authoritative universe of required acceptance criteria, needed for project-scoped
   coverage, comes from the approved graph and is not produced by this package.
5. **The apply transaction is not implemented.** `ClearanceRecord` is computed from a read.
   Persistence, provenance, auth, routes, the queue and analysis reconciliation are all out of
   scope here and remain later server work.
6. **Graph semantic validation is not this package's job.** `graphContentProblems` establishes
   that a graph is hashable, not that it is a valid graph: dangling edges, cycles, unsafe paths
   and missing providers are checked elsewhere, and `scripts/simulate_graph.py` plus Aayush's
   invalid-* fixtures remain the gate for those.

## What adopting this does NOT give you

No authentication — the server requires a bearer token to be present and cannot verify one.
No snapshot admission, candidate persistence, scheduling or execution. No lead approval: a
passing helper never implies approval, `canStart`, a successful run or full coverage. No
interface freeze — no owner has reviewed any of this.

A matching graph hash is not approval, provenance or semantic validity. A `ClearanceRecord` is
not proof that anything executed, and computing one does not write it: the apply transaction
still has to re-check the current source, the current attempt and each failure's version, and
it does not exist yet.
