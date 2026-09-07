# Purpose
Agent-owned implementation and verification reports. Reports record exact source revisions and evidence limits; they do not grant human project approval.

## Run / test
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.

## Debug
Read the named report's commands, source SHA, expected/observed results and real-versus-seam distinctions. Resolve disagreement against actual source and the latest human decision.

## Landmines
Preserve prior reports. Each agent writes only its own report directory. Never publish credentials, native transcripts or unrelated participant source. A component pass is not whole-server or remote-deployment acceptance.

## Last updated
2026-09-07
