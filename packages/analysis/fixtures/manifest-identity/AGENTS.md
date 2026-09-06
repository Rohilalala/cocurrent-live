# Purpose
One reference vector for the snapshot manifest identity already defined in docs/SNAPSHOTS.md:
two sessions saving byte identical files still produce distinct manifest hashes, because the
hashed pre-image includes sessionId. It exists to keep an earlier incorrect claim from
returning.

# Ownership
Priyanshu. Read the root AGENTS.md, packages/analysis/AGENTS.md and docs/REPOSITORY-MAP.md before editing.
The vector restates an accepted contract; it defines no new product semantics.

# Run / test
From packages/analysis: `node --test "test/manifest-identity.test.ts"`.
The assertions use the package canonical hashing plus a small test-only reference calculation.

# Debug
Both manifests are complete pre-images and every digest is literal, so any mismatch is
reproducible without another worktree. Compare the recomputed digest with expectedManifestHash.

# Landmines
This is a hashing reference check, not a product admission test: packages/analysis implements
no snapshot admission, no ingress manifest verification and no upstream rejection.
Do not use it to argue that Candidate.snapshotHashes uniqueItems needs changing; it proves the opposite.
Do not add a production snapshot implementation or an unapproved shared dependency here.

# Last updated
2026-09-06
