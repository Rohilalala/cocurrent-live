# Purpose
Reproducible evidence package for the CAP-01 native observation: exact commands, redacted config
shape, synthetic target before and after, artefact hashes, host versions and an allowlisted
observation table.

# Ownership
Satyam. Read the root AGENTS.md, ../../AGENTS.md and docs/CLIENT-CAPABILITIES.md before editing.

# Run / test
Nothing here executes. The offline suite is `../fixture-mcp-server.test.mjs`; native runs are
performed by a human on an authorized host and recorded here afterwards.

# Debug
Compare `run-manifest.json` artefact hashes against the current working tree before trusting any
stored observation. A hash mismatch means the fixture changed after the run was recorded and the
observation must be re-taken, not re-labelled.

# Landmines
Never store native transcripts, system prompts, authentication files, session tokens or unrelated
source here. Store only synthetic fixture artefacts and the allowlisted observation fields.
Never invent a timestamp, exit code or observation that was not actually recorded; write
NOT_RECORDED instead. A stored observation is evidence of one run on one host, not a capability claim.

# Last updated
2026-09-06
