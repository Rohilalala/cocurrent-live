# Purpose
Pure deterministic requirements-graph validation and context selection for CTX-01. No HTTP, database, filesystem or native-model imports belong here.

# Ownership
Aayush. Read the root AGENTS.md, packages/context/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root: `node --test packages/context/test/context.test.ts`, `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt in a virtual environment.
The pnpm/Vitest commands in docs/ENGINEERING.md replace the Node test-runner invocation once FND-01 lands.

# Debug
Read evidence/STATUS.md, coordination/agents/aayush/MEMORY.md and the exact failing command output.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Specs under specs/ are read-only here; request changes from Aditya through the contract-change template.
An update is only approvable when validateProposal gets the previous graph AND its approved revision number; never pass null to skip update validation. RETIRED_ID_REINSTATED, ID_KIND_CHANGED and SOURCE_RETARGETED are decided rules (U1-U3, option a, 2026-09-24; README, "Update validation"): change them only with a new recorded decision.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.

# Last updated
2026-09-18
