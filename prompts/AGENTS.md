# Purpose
Complete staged prompts for five externally operated agents. A prompt is not dispatched until the user supplies it and its prerequisites are accepted.

# Run / test
From repository root run `python3 scripts/validate_pack.py` and `git diff --check`.
Product commands are specified in docs/ENGINEERING.md and become executable after FND-01. Do not claim they exist before bootstrap.

# Debug
Read evidence/STATUS.md and the owning agent's latest report. Product failures must retain exact commands, exits and candidate versions.

# Landmines
Read root AGENTS.md. Stay inside assigned paths. New subdirectories require a local AGENTS.md before source edits. No secrets, guessed capabilities, silent contract changes or fabricated verification.

# Last updated
2026-09-06
