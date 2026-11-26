# Purpose
Pure analysis library: path/scope classification, approved-graph indexing, finding identity and evidence currency.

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
`scope.ts` (M7) is the one implementation of handoff scope digests and contribution views the server uses: entries `{path, sha256 | null, mode}` matched with this package's path rules, ordered by `comparePaths`, hashed with `canonicalHash`. Changing the entry shape or order changes every stored checkpoint digest.

# Last updated
2026-09-20
