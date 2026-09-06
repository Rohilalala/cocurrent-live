# RUN-01 candidate / profile interface note

From: aditya-2 (apps/runner) · To: Aditya (shared schemas), cc coordinator
Base: `c525557a59b91c36652052776110afe033afdf37` (`launch-v0.2.1`)
Implementation: `bc6537757640c2e5a9e2515c32de01d952dcb8b8` on `agent/aditya-2/w0`

This is a proposal, not an edit. No file under `specs/` or `packages/` was touched.
Independent runner work continues while this is under review.

## 1. What the runner actually consumed in the proof

The assembly primitive needs exactly these inputs, and nothing else:

| Input | Used for | Source today |
|---|---|---|
| `epochId` + baseline commit `B` | private store baseline, `baseline_mismatch` check | epoch record (no schema field yet, see request R2) |
| ordered participant list `{sessionId, manifestHash, sequence}` | deterministic assembly order | not expressible in `Candidate` today, see request R1 |
| per-snapshot `files[]` manifest | private index construction | `protocol.schema.json#/$defs/Snapshot` — sufficient as-is |
| blob bytes addressed by `sha256` | `hash-object -w` into the private store | blob store, out of schema scope |
| `specRevision`, `checkProfileDigest`, `runnerImageDigest`, `policyVersion` | candidate identity only | `Candidate` — sufficient as-is |

`Snapshot` needed no change. Its `files[]` shape (`upsert`/`delete`, `sha256`, `size`,
`100644`/`100755`) mapped directly onto `git update-index --index-info` records, and
`manifestHash` over the canonical snapshot minus `manifestHash` itself reproduced
byte-for-byte in `candidate.mjs`.

## 2. Candidate identity as implemented

`candidateIdentity()` hashes the canonical JSON (docs/CONTRACTS.md rules: recursively
sorted keys, preserved array order, no whitespace, integers only) of exactly:

```json
{
  "checkProfileDigest": "<64 hex>",
  "epochId": "epoch.1",
  "policyVersion": "0.2.0",
  "runnerImageDigest": "sha256:<64 hex>",
  "snapshotHashes": ["<64 hex>", "<64 hex>"],
  "specRevision": 3
}
```

`snapshotHashes` is sorted before hashing (it is a set, per docs/CONTRACTS.md), so
transport ordering cannot change the identity. A test asserts each of `epochId`,
`specRevision`, `checkProfileDigest` and `runnerImageDigest` changes the digest.

## 3. Contract requests

### R1 — `Candidate` cannot express assembly order (blocking for RUN-02 wiring)

**Concrete failure.** docs/VERIFICATION.md requires assembly "in stable session-ID
order". `Candidate.snapshotHashes` is an unordered, `uniqueItems` array of bare
manifest hashes with no session identity, so the runner cannot derive the required
order from a `Candidate` alone. `excludedSessions` carries session IDs, but included
sessions do not.

**Current.** `snapshotHashes: { type: "array", items: { pattern: "^[a-f0-9]{64}$" }, uniqueItems: true }`

**Proposed.** Keep `snapshotHashes` as the identity input, and add a sibling that
carries resolution:

```json
"participants": {
  "type": "array",
  "uniqueItems": true,
  "items": {
    "type": "object",
    "additionalProperties": false,
    "required": ["sessionId", "manifestHash", "sequence"],
    "properties": {
      "sessionId": { "type": "string", "pattern": "^[a-zA-Z][a-zA-Z0-9._-]{0,95}$" },
      "manifestHash": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
      "sequence": { "type": "integer", "minimum": 1 }
    }
  }
}
```

Example: `[{"sessionId":"session.api","manifestHash":"a…","sequence":9},
{"sessionId":"session.ui","manifestHash":"b…","sequence":7}]`.

`participants[].manifestHash` must be the same set as `snapshotHashes`, so identity
is unchanged and a server invariant test can assert the two agree. If you prefer not
to widen `Candidate`, the alternative is a separate resolved `RunnerJob` input and
`Candidate` stays an identity-only object; either works for me, but the runner cannot
proceed on `Candidate` as it stands.

**Consumers.** Server scheduling (yours), runner (mine), analysis findings that name
sessions (Priyanshu). **Checks needed.** Schema fixture + a negative control where
`participants` and `snapshotHashes` disagree.

### R2 — no baseline commit is reachable from a `Candidate`

**Concrete failure.** The runner must verify each snapshot's `baseCommit` against the
epoch baseline and return `baseline_mismatch` otherwise. `Candidate` has `epochId` but
no baseline; `Snapshot.baseCommit` is participant-declared and therefore untrusted for
this check. In the proof I passed `B` in out of band, which is not a shipping design.

**Proposed.** Either add `baseCommit` (`^[a-f0-9]{40,64}$`) to `Candidate`, or freeze
an epoch record with `{epochId, baseCommit, createdAt}` that the runner reads. I have
no preference; I need one authoritative source.

### R3 — `checkProfileDigest` has no defined preimage

**Concrete failure.** `Candidate.checkProfileDigest` is `^[a-f0-9]{64}$` and
`check-profile.schema.json` has no digest field, so two implementations can compute
different digests for the same profile and silently produce different candidate
identities.

**Proposed.** Define it as `sha256(canonicalJson(profile))` over the entire approved
profile object using the docs/CONTRACTS.md canonicalization, with a shared fixture
(profile JSON + expected digest) so Python and JS parity is testable. My
`canonicalJson()` already implements those rules and can be the JS reference.

### R4 — `runnerImageDigest` format is unconstrained

`Candidate.runnerImageDigest` is `minLength: 1` and `check-profile.schema.json`'s is
too. An empty-ish or tag-shaped value would let a mutable tag masquerade as an
immutable image. **Proposed.** `"pattern": "^sha256:[a-f0-9]{64}$"` in both, and a
negative control rejecting `node:22`.

### R5 — runner result shape (proposal only, no schema edit requested yet)

The runner produces this today; I would rather agree it before RUN-02 than retrofit.
Deterministic classification into `Finding` stays Priyanshu's, consuming this:

```ts
type AssemblyResult =
  | { status: 'assembled'; tree: string; commit: string; order: string[] }
  | { status: 'conflict'; order: string[]; failedAt: string; mergedSoFar: string[];
      conflicts: string[]; messages: { type: string; message: string }[] };
```

`conflict` deliberately carries no tree. `messages` are bounded (max 20 records, 500
bytes each) and come straight from `git merge-tree -z`. Mapping onto the existing
`Candidate.status` enum: `assembled` → `checking`, `conflict` → `conflict`.

`RunnerService.verify(candidate, profile)` from docs/CONTRACTS.md still holds; with R1
and R2 resolved its input is complete.

## 4. Not requested, deliberately

No change to `Snapshot`, `Finding` or `check-profile.schema.json` beyond R3/R4. The
trusted-harness invariant (fixed entrypoint in the image, candidate mounted separately)
needs no schema field — `cwd: "."` already means the harness root — and is RUN-02 work.
