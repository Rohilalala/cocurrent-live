# Manifest identity vector

**Question.** Do two sessions that save byte identical files produce the same manifest hash?

**Answer: no.** docs/SNAPSHOTS.md hashes the whole canonical manifest excluding only
`manifestHash`. That pre-image includes `sessionId` as well as `projectId`, `epochId`,
`baseCommit`, `sequence`, `specRevision`, `intentRevision` and `files`, so two sessions with an
identical `files` array still hash differently. Equal digests from distinct sessions would be a
SHA-256 collision, not ordinary duplicate-overlay behaviour.

`vector.json` holds both complete pre-images and the literal expected digests:

| Manifest | sessionId | Expected manifestHash |
|---|---|---|
| A | `session.api` | `0a4b7c784d820f80bfc344b8a7db50b93367b23959ea1aff77b5e08007bdb855` |
| B | `session.ui` | `cbd62d1f704e4860d5b47ea097637bfe396905c9d38456cef912fe428e2c56ad` |

B is exactly A with only `sessionId` changed. The single file is `src/shared.txt`, UTF-8
`hello` followed by one LF (6 bytes), blob digest
`5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03`. `baseCommit` is fixture
data identifying the synthetic project baseline; it is not an instruction to check out that
commit.

Canonicalisation follows docs/CONTRACTS.md: recursively sorted keys, preserved array order,
UTF-8 JSON without whitespace, no non-integer numbers. `test/manifest-identity.test.ts` checks
the digests with the package `canonicalJson` plus `sha256Hex` **and** with a small test-only
reference calculation, then asserts equal `files`, different `sessionId`, both exact digests and
that the digests differ, so a candidate containing both satisfies
`Candidate.snapshotHashes` `uniqueItems`.

The negative control copies A's digest onto B and requires the hash-equality assertion to fail.
That is a hashing reference check only: **this package implements no snapshot admission, no
ingress manifest verification and no upstream rejection**, so it is not a product admission test.

## Why this vector exists

An earlier revision of `packages/analysis/README.md` and report ANA-01-3 claimed that identical
overlays force duplicate manifest hashes and asked for `Candidate.snapshotHashes` `uniqueItems`
to be removed. That request is **withdrawn**; the claim was wrong, and this vector is the
executed evidence. The historical reports stay unchanged and the correction is recorded in
ANA-01-4.
