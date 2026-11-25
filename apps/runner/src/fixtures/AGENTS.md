# Purpose
Runner-owned TEST fixtures for `apps/runner/src`. Currently one file:
`trusted-inventory-source.json`, which records the three trusted-check file paths and their full
raw-byte SHA-256 digests together with the exact commit they were taken from.

# Ownership
Aditya 2. This is a copied test expectation, deliberately separate from the source package.

# Run / test
Consumed by `node --test apps/runner/src/trusted-inventory.test.mjs`. Nothing here is executed.

# Landmines
- These are PER-FILE digests. They are NOT an aggregate `fixtureDigest`, whose pre-image is an
  undecided shared contract, and they are not image identity, provenance or authorization.
- This is a copy, not the source of truth. `packages/analysis/fixtures/trusted-check/index.json` at
  commit `352e369e6b37df557cfc24f27510e8e188ad3393` is, and it is Priyanshu's. Re-derive from source
  with `git show <commit>:<path> | shasum -a 256`; never transcribe a truncated report value.
- A copied expectation is not a production approval and confers no authorization to execute the
  harness or any candidate.
- The relative layout matters: the harness entry imports `../../account/...`. A trusted tree that
  flattens these paths breaks it.

# Last updated
2026-09-06
