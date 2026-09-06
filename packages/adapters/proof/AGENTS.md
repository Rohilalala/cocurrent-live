# Purpose
Holds clearly labeled CAP-01 capability-proof fixtures for native client evidence.
Nothing here is a production adapter, a production MCP server, or an installable product artifact.

# Ownership
Satyam. Read the root AGENTS.md, docs/ADAPTERS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Proof fixtures are executed manually against a real native client; see proof/cap-01/README.md.
There is no `pnpm` script here: root manifests are an FND-01 deliverable owned by Aditya.

# Debug
Fixture diagnostics go to stderr only; stdout carries JSON-RPC protocol bytes only.
Read the captured evidence under coordination/reports/satyam/ and the exact failing command output.

# Landmines
Never install a proof fixture on a production path or let it return synthetic success for a real operation.
Never write native credentials, session tokens or full native transcripts into this directory.
Fixture records are synthetic; they are not approved product context and grant no approval authority.

# Last updated
2026-09-06
