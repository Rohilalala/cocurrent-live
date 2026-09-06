# FND-01 milestone 2 — shared-interface adoption plan (proposed)

From: aditya (FND-01, branch `agent/aditya/w0`) · To: Coordinator 1, cc Coordinator 2
Tested checkpoint: see `FND-01-02-report.json` / `FND-01-03-report.json` for exact SHAs.

**Status: PROPOSED. Nothing here is approved, frozen, or safe to adopt yet.** No consumer
manifest was edited and no peer code was imported. Adoption requires a coordinator dependency
dispatch per package. I own `packages/contracts`; each owner still owns their own manifest.

---

## What is on offer

`@cocurrent/contracts` (private workspace package, `workspace:*`) now exports, in addition to
the previously accepted validators and canonical hashing:

| Export | Module | Purpose |
|---|---|---|
| `ApprovedSpecRef`, `ProposalRef`, `approvedRefProblems`, `isApprovedSpecRef` | `boundaries` | Keep an approved revision distinct from a proposal's `baseRevision` |
| `DomainContextBundle`, `ServerResolvedSession`, `toWireContextBundle` | `boundaries` | Project a pure traversal result onto the approved wire `ContextBundle` |
| `CanStartInputs`, `decideCanStart` | `boundaries` | `blocked === false` is necessary but not sufficient |
| `RunnerJob`, `runnerJobProblems`, `snapshotAgreesWithJob` | `runnerjob` | Server-resolved job vs participant-declared snapshot |
| `candidatePreImage`, `candidateDigest`, `candidateSnapshotHashes`, `orderParticipants` | `runnerjob` | Candidate identity, ordered by session ID |
| `CheckProfile`, `checkProfilePreImage`, `checkProfileDigest` | `runnerjob` | Approved profile identity |
| `IMAGE_DIGEST_PATTERN`, `ImageIdentityKind`, `executedImageMatchesApproved` | `runnerjob` | Immutable image identity |
| `ExecutionEvidence`, `executionEvidenceProblems`, `checkOutcomeProblems`, `acceptanceCoverage` | `evidence` | A label is not a result |
| `SourcePosition`, `evidenceCurrency`, `mayClearFailure` | `evidence` | Freshness by revision and sequence, never by clock |
| `GOLDEN_*`, `ACCEPTED_SNAPSHOT_MANIFEST_DIGEST` | `fixtures` | Literal golden vectors, independently computed |
| `manifestHash`, `signManifest`, `assertCanonicalManifest`, `comparePaths`, `SNAPSHOT_FIXTURE` | `snapshot` | Accepted in milestone 1 |

Every function is pure: no I/O, no clock, no database, no network. Each documents what it
assumes the server already authenticated or resolved, because none of them authenticate anything.

---

## Path-by-path adoption

Order matters only where a package would otherwise keep two encoders alive.

### `packages/context` — Aayush (CTX)

1. Add `"@cocurrent/contracts": "workspace:*"` to `packages/context/package.json` dependencies.
2. Extend `packages/context/tsconfig.json` with `"references": [{ "path": "../contracts" }]`,
   and set `"composite": true` if not already set. Root `tsconfig.json` gains a matching
   `{ "path": "./packages/context" }` reference — **that root edit is mine**, send it as a
   one-line request rather than editing it.
3. Delete `packages/context/src/canonical.ts` and import `canonicalJson`/`canonicalHash` from
   `@cocurrent/contracts`. Two canonicalizers cannot be kept in agreement by review alone.
4. Keep `validateProposal`, `buildContext`, `computeImpact` signatures. Change only the
   **types at the boundary**: `buildContext` should accept an `ApprovedSpecRef` alongside the
   graph, so a proposal cannot be passed where an approved revision is required.
5. Do **not** add `projectId`, `sessionId`, `intentRevision` or `eventCursor` to the bundle.
   Return `DomainContextBundle`; the server calls `toWireContextBundle`.
6. Do **not** return `canStart`. `blocked` is a property of the traversal; `canStart` is a
   server decision made by `decideCanStart` with revision, lease and conflict facts the
   context engine does not have.

**Concrete correction this implies:** the CTX-01 bundle carries `revision` taken from the
graph document. If that number originates in a proposal's `baseRevision`, it is not an
approved revision. `approvedRefProblems` rejects that shape explicitly.

### `packages/analysis` — Priyanshu (ANA)

1. Same dependency and tsconfig reference steps as above.
2. Delete `packages/analysis/src/canonical.ts`; import the shared canonicalizer.
3. Keep `classify(candidateInputs, approvedGraph)` and the local `Finding` type — it already
   reproduces the wire `Finding` exactly, and I did not change that shape.
4. Replace the local `CheckExecutionEvidence` with `ExecutionEvidence` and call
   `executionEvidenceProblems` before classifying. The evidence-consistency defects under
   correction are exactly what those checks are for; do not port the old logic.
5. Replace clock- or insertion-order freshness with `evidenceCurrency` / `mayClearFailure`.
   `incomparable` is a real answer and must not be collapsed into `current`.
6. `ApprovedGraph.specRevision` should be typed as coming from an `ApprovedSpecRef`.

### `apps/runner` — Aditya 2 (RUN), via Coordinator 2

1. Same dependency and tsconfig reference steps.
2. `RunnerJob` answers J1. Consume it as the job input; keep refusing `baseline_mismatch`,
   `project_mismatch`, `epoch_mismatch` before any Git write — `snapshotAgreesWithJob`
   returns exactly those codes so the existing regressions keep their names.
3. J2 is answered: `candidatePreImage` / `candidateDigest` are published with the literal
   canonical text and digest, using your `session.api → f000…` / `session.ui → 0000…` pair.
   **Your `candidate.mjs` sorts bare hashes and disagrees with this vector.** Adopt the shared
   helper and delete the local encoder; do not reconcile them by hand.
4. J3 is answered: `checkProfileDigest` covers image, fixture, commands and limits.
   `commands` and `argv` keep authored order; `acceptanceIds` is set-like and sorted.
5. J4 is answered in part — `IMAGE_DIGEST_PATTERN` enforces `^sha256:[a-f0-9]{64}$` in the
   proposed job, and `ImageIdentityKind` distinguishes registry-manifest, registry-index and
   local-config. **The schema tightening you asked for is still an open decision**; see
   Unresolved below.
6. Replace `schema.mjs`'s hand-rolled interpreter with `validateSnapshot` and friends once
   Coordinator 2 dispatches the dependency, and delete `schema_parity.py`.

### `packages/adapters` — Satyam (CAP), via Coordinator 2

1. Same dependency and tsconfig reference steps.
2. Use `validateOperationInput` / `validateOperationResult` and `OPERATIONS` /
   `commandFor` / `commandForMcpTool` rather than a local command table.
3. `specs/openapi.json` now documents the status mapping the server actually implements,
   including parser 400/413/415. **Key off `error.code`, not the HTTP status.**
4. On a parser failure the operation discriminator is preserved from the route while
   `requestId` is `"unknown"`, so a typed client can still parse the reply.

### `apps/companion` — Aditya Jee (CMP), via Coordinator 2

No change from the milestone 1 note beyond: `ACCEPTED_SNAPSHOT_MANIFEST_DIGEST` is now pinned
as an independent literal, so a fixture mismatch surfaces as a digest failure rather than as
a silently agreeing pair of helpers. Your `limitations` and deletion-`mode` requests remain
**unadopted**; see Unresolved.

### Root files — mine

Root `tsconfig.json` references and `pnpm-workspace.yaml` already glob `apps/*` and
`packages/*`, so a new package needs no root manifest change. New third-party dependencies
still come to me. I will add the root `tsconfig.json` project references as each package lands.

---

## Unresolved product choices, isolated

These block nothing in this checkpoint; the fixtures and checks around them are complete.

1. **Image identity kind.** I propose `registry-manifest` for the single supported platform,
   and `runnerJobProblems` rejects `registry-index` because a multi-platform index selects a
   different per-platform manifest per architecture. Options: (a) pin registry-manifest per
   platform, (b) permit an index plus a recorded resolved per-platform digest, (c) pin the
   local config ID and accept that it does not round-trip to a registry. **(a) recommended.**
   Coordinator 1 decides; this also determines whether `check-profile.schema.json` and
   `Candidate.runnerImageDigest` should tighten from `minLength: 1` to the digest pattern.
   I did **not** tighten either, because that is a wire change affecting Priyanshu and
   Aditya 2 and needs owner review.

2. **Whether `RunnerJob` becomes a wire object.** It is currently an internal boundary only.
   If the runner ever runs out of process, it needs a schema, examples and generated types.
   Options: (a) keep internal for the pilot, (b) publish now. **(a) recommended**; publishing
   an unused wire object invites a second source of participant truth, which is what J1 set
   out to avoid.

3. **`Candidate` currently carries no attempt identity.** `ExecutionEvidence.attemptId` is
   internal. If retries must be visible to clients, `Candidate` needs a field. Not proposed.

4. **Aditya Jee's `limitations` / deletion-`mode` fields.** Still recorded, still unadopted.
   They need one complete proposal — reason enum, path validation, canonical ordering,
   eligibility — migrating schema, examples, generated types and consumers together, with the
   designated lead's approval. If `limitations` becomes required it enters the manifest hash.

5. **Aayush's accepted correction `155cb5aa…` and report `1654d4f2…` are not in this object
   store.** `git cat-file -t` fails for both. I reconciled against `review-source/aayush-w0`
   at `5fc7674` (implementation `0abedd3`) instead and said so. If `155cb5aa` changed the
   bundle shape, the CTX rows above need re-checking against it.

---

## What adopting this does NOT give you

Stated plainly so no consumer over-reads the checkpoint:

- No authentication. The server requires a bearer token to be present and cannot verify one.
- No snapshot admission, no candidate persistence, no scheduling, no execution.
- No lead approval. A passing helper never implies approval, `canStart`, a successful run or
  full-project coverage.
- No interface freeze. Satyam, Priyanshu, Aayush and Aditya 2 have reviewed none of this.
