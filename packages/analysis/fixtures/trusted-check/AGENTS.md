# Purpose
Deterministic fixtures for the trusted-check tampering question: if a candidate breaks ctr.email
and then changes its own package scripts or its own tests to report success, does the separately
selected trusted check still detect the broken contract? Executable inputs for the later
trusted-harness integration owned by Aditya 2 through Coordinator 2.

# Ownership
Priyanshu. Read the root AGENTS.md, packages/analysis/AGENTS.md and docs/REPOSITORY-MAP.md before editing.
This is the fixture half only. apps/runner, container isolation and execution provenance are not owned here.

# Run / test
From packages/analysis: `node --test "test/trusted-check.test.ts"`.
The trusted entry point can also be run directly:
`node fixtures/trusted-check/harness/run-check.mjs --candidate fixtures/trusted-check/candidates/missing-email`
Exit 0 means the candidate satisfies the approved contract, 1 means it breaks it, 2 is a harness error.

# Debug
Every candidate root is a separate committed directory, so a case reproduces without materialisation.
The trusted report on stdout records the sha256 of the producer and consumer it actually executed;
compare that with `expectedProducerSha256` in index.json before suspecting the harness.

# Landmines
Never resolve the executable or argv from a candidate package.json or test configuration; the calling
test chooses `process.execPath` plus an argument array, never a shell string.
Never read a candidate-written file as a result. The outcome is the trusted process exit plus its stdout.
Keep exactly one definition of the acceptance scenario in fixtures/account/scenario.ts, shared by the in-process
check and this entry point. Response-shape validation alone is not acceptance verification.
These fixtures are not a sandbox: an out-of-tree local file proves nothing about containment, image
immutability, provenance or a deployed runner. Those stay `pendingUpstream` in index.json.
Keep process and filesystem work in fixtures and tests; the classifier stays pure.

# Last updated
2026-09-06
