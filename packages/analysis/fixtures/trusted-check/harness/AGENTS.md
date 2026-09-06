# Purpose
The trusted account-email check entry point, stored outside every candidate root.

# Ownership
Priyanshu. Read the root AGENTS.md and packages/analysis/AGENTS.md before editing.

# Run / test
`node fixtures/trusted-check/harness/run-check.mjs --candidate <candidate root>` from packages/analysis.
Exercised by `node --test "test/trusted-check.test.ts"`.

# Debug
The harness prints one JSON line describing the mapping, the outcome and the digests of the candidate
sources it imported. A wrong candidate digest means the wrong source was executed.

# Landmines
Resolve the acceptance scenario and the shape validator from the trusted fixture tree only, and the
producer/consumer from the `--candidate` root only. Do not import the trusted account producer or consumer here: that would let a
cached compatible import stand in for the candidate under test.
Changing this file changes its recorded digest in index.json; regenerate the digests deliberately.

# Last updated
2026-09-06
