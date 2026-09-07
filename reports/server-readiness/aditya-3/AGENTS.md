# Purpose
Server-readiness findings for the `codex/aditya-3-server-check-20260907` assignment: REPORT.md and
REPORT.json covering clean-machine onboarding and end-to-end server usability of the integration candidate.

# Ownership
aditya-3. This directory holds only this assignment's reports; other agents keep their own.

# Run / test
The reports are written from observed runs. Every claim carries the exact command, exit code and duration,
and separates passed / failed / skipped / not_run. A suite pass is component evidence, not server
acceptance.

# Debug
Reproduce from the commands recorded in REPORT.json. Resource names all carry the `cc-sr-a3` prefix.

# Landmines
Label actual HTTP/DB/container evidence separately from injected seams. Missing Docker, a database, build
tools, telemetry or a native invocation is NOT a pass; it is not_run with the reason.
Never include tokens, database URLs, raw native transcripts or unrelated user source.
This is an explicitly labelled integration candidate, not an approved release.

# Last updated
2026-09-07
