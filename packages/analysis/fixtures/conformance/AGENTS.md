# Purpose
Portable interface conformance corpus for packages/analysis: plain JSON cases with the local
classification each one currently produces, plus the upstream behaviour that is still required
and unimplemented. Written for Aditya's shared-validator work and Aditya 2's runner boundary.

# Ownership
Priyanshu. Read the root AGENTS.md, packages/analysis/AGENTS.md and docs/REPOSITORY-MAP.md before editing.
The corpus describes provisional local views; it does not freeze any shared wire object.

# Run / test
From packages/analysis: `node --test "test/conformance.test.ts"` executes every `expectedLocal` expectation.
Consumers outside this package read `index.json` and `cases/*.json` directly: no import of the analysis
test helpers, no dependency to install, no machine-specific path and no credential.

# Debug
Every identifier and digest is synthetic and fixed, so a case reproduces byte for byte.
Compare the failing case file with `expectedLocal` in `index.json` before changing any source.

# Landmines
`upstreamGate.status: "pending"` means the behaviour is not implemented or executed by this package and no owner
integration evidence has been accepted here; it says nothing about another agent's unseen branch. Never satisfy it with a mock.
Do not turn a case into a passing expectation by weakening candidate identity or error semantics.
Do not add unapproved fields (for example Finding.sessionIds) to a case, and do not present CheckExecutionEvidence as public protocol.

# Last updated
2026-09-06
