# Purpose
Owns packages/context responsibilities defined in docs/REPOSITORY-MAP.md.

# Ownership
Aayush. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

Ranking policy and bundle semantics: README.md in this directory.

# Run / test
From the workspace: `pnpm --filter @cocurrent/context test`, `pnpm --filter @cocurrent/context typecheck` and `pnpm --filter @cocurrent/context build` (Node 24.20.0, pnpm 10.11.0).
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt in a virtual environment.
Runtime package commands are targets in docs/ENGINEERING.md; they become available after FND-01.

# Debug
Read evidence/STATUS.md, your own coordination/agents memory, and the exact failing command output.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.
Create a directory guide before adding source in a new directory. Keep per-agent reports separate.

# Last updated
2026-09-06
