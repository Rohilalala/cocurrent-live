# Purpose
Owns apps/companion responsibilities defined in docs/REPOSITORY-MAP.md.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. The machine-readable
assignment ID stays `aditya-jee` in reports, STATUS and coordination paths because the approved schema
enumerates it. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
Companion proof harness (CMP-01 milestones 1 and 2, offline, zero dependencies): `apps/companion/proof/run-proof.sh`,
which runs the four `node --test` suites then validates the emitted snapshots
against `specs/protocol.schema.json#/$defs/Snapshot`. See apps/companion/proof/AGENTS.md.
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt in a virtual environment.
Runtime package commands are targets in docs/ENGINEERING.md; they become available after FND-01.

# Debug
Read evidence/STATUS.md, your own coordination/agents memory, and the exact failing command output.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
`apps/companion/proof/` is a labelled proof harness, not the production companion: no Chokidar, no
transport, no local SQLite cache yet. Do not cite it as product end-to-end evidence. Its repeat-capture
suite proves EXPLICIT full-scan recovery, never watcher timing or reconnect.
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.
Create a directory guide before adding source in a new directory. Keep per-agent reports separate.

# Last updated
2026-09-06
