# Purpose
One committed candidate root per case: participant-editable producer, consumer, package manifest and
candidate-owned test, including the deliberately tampered variants.

# Ownership
Priyanshu. Read the root AGENTS.md and packages/analysis/AGENTS.md before editing.

# Run / test
Selected by `test/trusted-check.test.ts` through the trusted entry point; never run as a suite themselves.

# Debug
Each case is an isolated directory, so its module identity and process identity are distinct.
`index.json` records the exact changed paths and the expected producer digest for each case.

# Landmines
Candidate scripts must stay harmless: print or exit, write nothing and read nothing outside their own
fixture root. Never add a dependency, an install step, a network call or a real customer repository.
These files are the subject under test, never a source of trusted assertions or of trusted argv.

# Last updated
2026-09-06
