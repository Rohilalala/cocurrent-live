# FND-01 shared-interface adoption plan (proposed) — revision 2

From: aditya (FND-01, branch `agent/aditya/w0`) · To: Coordinator 1, cc Coordinator 2
Revision 2 rewritten for the FND-01-04 correction. Revision 1 is superseded; its
`packages/context` and `packages/analysis` rows were written against source I could not
read at the time and are corrected here.

**Status: PROPOSED. Nothing is approved, frozen, or safe to adopt yet.** No consumer manifest
was edited and no peer source was imported or merged. Adoption requires a coordinator
dependency dispatch per package.

Peer checkpoints read **read-only** for this revision, fetched into `refs/remotes/peer-review/*`
(no merge, no reset):

| Package | Accepted checkpoint | Implementation |
|---|---|---|
| `packages/context` (Aayush) | `89df9badb5410cf02432149727d17703a38da9ea` | `6c4e17d` |
| `packages/analysis` (Priyanshu) | `c8cf2db98a77ee805653b2a69da34942e7e9961b` | `2371c6c`, earlier accepted `9542388e` |

Aayush is now on isolated diff/impact work; later commits are not assumed accepted. Runner,
adapters and companion review stays with Coordinator 2 — Aditya 3 executes the companion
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
| `ApprovedCheckMapping`, `approvedMappingFromProfile`, `approvedAcceptanceIds` | `evidence` | The authority for which check proves which criterion |
| `ExecutionEvidence`, `executionEvidenceProblems`, `checkOutcomeProblems`, `acceptanceCoverage` | `evidence` | A label is not a result |
| `compareSourcePosition`, `SourcePositionRelation` | `evidence` | **Partial** relation only |
| `decideFailureClearing`, `ExistingFailure`, `AttemptOrdering` | `evidence` | Checked clearing decision |
| `GOLDEN_*`, `ACCEPTED_SNAPSHOT_MANIFEST_DIGEST`, `GOLDEN_VECTOR_SCOPE` | `fixtures` | Literal vectors, independently computed |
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
| `DomainContextBundle` | gained `prerequisiteTaskIds`, `contractBoundaries`, `renderedBytes`, `budgetBytes`; `blockedReasons[].ids` |
| `CanStartInputs` | gained `satisfiedPrerequisiteTaskIds`, `ambiguousTaskIds`, `scopeEligibility` |
| `ResolvedSnapshotIdentity` | gained `specRevision`, `intentRevision` |
| `GOLDEN_RUNNER_JOB.checkProfileDigest` | now the real `GOLDEN_PROFILE_DIGEST`, so candidate text/digest literals changed |

`mayClearFailure` was removed rather than commented, because it returned `true` for evidence
whose own validator rejected it and for evidence describing a different candidate.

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
5. **Proposed signature change, stated explicitly** (revision 1 wrongly said "keep the
   signature" while describing a change): `buildContext(approvedGraph, intent, limits)` would
   become `buildContext(approvedGraph, approved: ApprovedSpecRef, intent, limits)`, so
   `bundle.revision` provably comes from an approved revision rather than from
   `graph.baseRevision`. **This is a proposal for you and Coordinator 1, not a decision.**
   Until it lands, the server must not paper over the gap: `toWireContextBundle` now
   **refuses** a bundle whose `revision` disagrees with the approved reference rather than
   stamping the current number onto older content.
6. `Intent`: yours has optional fields; the wire `Intent` requires all seven. The server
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
   the gap `decideFailureClearing` fills: it takes the `ExistingFailure` (failed check IDs,
   uncovered criteria, excluded sessions) and a server-assigned `AttemptOrdering`, and
   refuses on `STALE_ATTEMPT`, `COVERAGE_TOO_NARROW` or `PARTICIPANTS_DROPPED`. Adopt it as
   the **caller-supplied decision layer above** your eligibility check, not as a replacement.
4. `compareSourcePosition` is a low-level partial relation. Do **not** substitute it for your
   `evidenceCurrency`, which checks epoch, revision, profile and snapshot-set identity.
5. Your local `Finding` reproduces the wire `Finding` exactly; no change, and I have not
   touched that shape.
6. Optional: derive coverage from `approvedMappingFromProfile(profile)` so an echoed
   acceptance ID cannot earn coverage.
7. Your latest conformance checkpoint has a documentation/fixture correction pending for a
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

1. `buildContext` signature change (item 5 under `packages/context`) — Aayush + Coordinator 1.
2. Whether `Candidate` ever needs a visible attempt identity. Not proposed.
3. **Execution provenance is not implemented and is not simulated.** `decideFailureClearing`
   decides current-evidence bookkeeping; nothing here attests that the approved image ran or
   that a runner report is honest. That attestation is upstream and pending.
4. Where `AttemptOrdering.ordinal` is assigned. It must be a server-assigned monotonic value,
   not a clock; the server component that assigns it does not exist yet.
5. Who compares each snapshot's `intentRevision` to that session's authoritative current
   intent. `ResolvedSnapshotIdentity` now carries the field so it is not silently skipped;
   the **server** must do the comparison at participant selection, since the job deliberately
   has no single shared intent revision and neither the helper nor the runner holds it.

## What adopting this does NOT give you

No authentication — the server requires a bearer token to be present and cannot verify one.
No snapshot admission, candidate persistence, scheduling or execution. No lead approval: a
passing helper never implies approval, `canStart`, a successful run or full coverage. No
interface freeze — no owner has reviewed any of this.
