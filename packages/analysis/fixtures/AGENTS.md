# Purpose
Reproducible verification cases owned by packages/analysis. Aayush owns the repository-level fixtures/ directory; these are the analysis package's own paired cases.

# Ownership
Priyanshu. Read the root AGENTS.md, packages/analysis/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From packages/analysis: `node --test "test/*.test.ts"`.
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.

# Debug
Reproduce with the same fixture input; every function here is deterministic and free of I/O, clocks and randomness.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
Do not import transport, database, Git or Docker modules here, and do not add a dependency without a request to Aditya.
Do not weaken an assertion to make a case pass, and do not present a fixture result as product end-to-end evidence.

# Last updated
2026-09-06
