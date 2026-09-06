# RUN-01 candidate / job interface note — revision 2

From: aditya-2 (apps/runner) · To: Aditya (shared schemas), cc coordinator
Foundation: `c525557a59b91c36652052776110afe033afdf37` (`launch-v0.2.1`)
Correction implementation: `5fb5a7ecb7f8598f450dd302c09fda3cf79a6194` on `agent/aditya-2/w0`

Supersedes `RUN-01-01-interface-note.md`, which is preserved unchanged. This is a proposal,
not an edit; no file under `specs/` or `packages/` was touched. Independent runner work continues.

## What changed since revision 1

Revision 1 asked for `Candidate.participants` and a `Candidate.baseCommit`. The coordinator triage
(`runner-contract-triage-01.md`) prefers a server-created **resolved RunnerJob** instead, and it is
right: `Candidate` references persisted snapshots by hash, and each persisted `Snapshot` already
carries `sessionId`, `sequence`, `epochId` and `baseCommit`. Duplicating those into a public
`Candidate` would create two independently writable sources of participant truth. **I withdraw R1
and R2 as schema widenings of `Candidate` and re-request them as a resolved job.**

Critically: **A1 did not wait for any of this.** The proof already receives B as a job input, and the
correction pins it. The defect was that the pin did not exist, not that the schema was missing.

## Request J1 — a resolved RunnerJob (replaces R1 and R2)

The runner must never decide its own baseline from a participant declaration, and must never fetch
mutable source to discover one. Proposed internal (not public wire) shape:

```ts
type RunnerJob = {
  projectId: string;
  candidateDigest: string;          // identity being verified
  epochId: string;
  baseCommit: string;               // authoritative B, ^[a-f0-9]{40,64}$
  specRevision: number;
  participants: Array<{             // exactly one selected snapshot per session
    sessionId: string;
    manifestHash: string;
    sequence: number;
  }>;
  checkProfileDigest: string;
  runnerImageDigest: string;        // ^sha256:[a-f0-9]{64}$
  policyVersion: string;
};
```

Producer obligations (server): resolve each selected hash to a persisted snapshot under the
authorized project; verify each resolved manifest hash; reject duplicate sessions, missing expected
participants, unknown hashes, and any snapshot whose project/epoch/baseline/spec disagrees with the
job. Consumer obligations (runner, implemented today against the pinned context): refuse any
snapshot whose `baseCommit`, `projectId` or `epochId` differs from the job, before any Git write.

What the proof does now, as the local stand-in: `pinRunnerContext(store, {projectId, epochId,
baseCommit})` writes a runner-owned context file inside the private store; `importBaseline` pins the
commit it actually verified; `writeSnapshotCommit` refuses `baseline_mismatch`, `project_mismatch`,
`epoch_mismatch` or `no_runner_context` before touching the index. Eight regressions cover it,
including the ancestor-already-present case the review specifically asked for.

## Request J2 — publish the candidate identity pre-image, with a discriminating fixture

**This is now a correction request against my own helper, not a feature request.**
`docs/VERIFICATION.md` says snapshot hashes ordered by **session ID**. `candidate.mjs` sorts the bare
**hash strings**, because a `Candidate` exposes no session identity. Those rules coincide only by
luck. I have marked the helper PROVISIONAL in source and added a test proving the two orderings
genuinely disagree:

| sessionId | manifestHash |
|---|---|
| `session.api` | `f000…0` |
| `session.ui`  | `0000…0` |

Session order gives `[f000…0, 0000…0]`; hash order gives `[0000…0, f000…0]`. Please publish the exact
pre-image and a **golden fixture using a pair like this**, so the two rules cannot be confused, plus
expected canonical text and digest with Python/JS parity. Until then neither my encoder nor the
shared one (itself under correction) should be called an accepted reference, and my digest must not
be frozen as the canonical identity.

## Request J3 — `checkProfileDigest` pre-image (unchanged from R3)

Define it as SHA-256 of the canonical schema-valid approved profile object, no transport or
credential metadata, argv and check sequences order-preserving, any set-like array explicitly
ordered. Publish canonical text plus digest with Python/JS parity, using the shared accepted
canonicalizer once it lands.

## Request J4 — immutable image identity (unchanged from R4)

`minLength: 1` lets a mutable tag masquerade as an immutable image. Proposed
`"pattern": "^sha256:[a-f0-9]{64}$"` in both `Candidate` and `check-profile.schema.json`, with a
negative control rejecting `node:22`. Please also state explicitly whether this is a registry
manifest digest, a local image/config ID, or a multi-platform index digest; they are not
interchangeable, and the runner must execute the approved resolved image.

## Request J5 — assembly result union (unchanged from R5, one addition)

```ts
type AssemblyResult =
  | { status: 'assembled'; tree: string; commit: string; order: string[] }
  | { status: 'conflict'; order: string[]; failedAt: string; mergedSoFar: string[];
      conflicts: string[]; messages: { type: string; message: string }[] };
```

`conflict` carries no tree. `messages` are bounded at 20 records and 500 **bytes** each — the
correction keeps that stated in bytes, as the triage asked. Per the triage, **refusal is a third,
separate outcome and not a Git conflict**: admission failures surface as typed errors with codes
`schema_invalid`, `baseline_mismatch`, `project_mismatch`, `epoch_mismatch`, `no_runner_context`,
`baseline_missing`, `path_absent`. Classification into `Finding` stays Priyanshu's.

## Note on Snapshot sufficiency

Revision 1 said "`Snapshot` needed no change". That was scoped to assembly input, and I am narrowing
it: Aditya Jee's pending `limitations` and deletion-`mode` requests are unresolved, so I make **no
claim** that the current `Snapshot` is sufficient for runtime eligibility decisions. A snapshot whose
capture refused required source should not silently become an assembled green candidate. That
interacts with candidate selection, not with the assembly primitive, and I am not proposing the field.

## Dependency direction

`schema.mjs` is a labelled proof-only interpreter of the authoritative schema file, held to the real
Draft 2020-12 validator by `schema_parity.py`. When the shared validation package is accepted I will
consume it through an explicit dependency dispatch and delete the interpreter — not by copying source.
