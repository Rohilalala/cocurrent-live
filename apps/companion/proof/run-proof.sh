#!/bin/sh
# CMP-01 proof runner (milestones 1 and 2). Offline, synthetic fixtures only.
# Usage: apps/companion/proof/run-proof.sh [python-interpreter]
# Default interpreter is the worktree planning virtual environment created per
# docs/ENGINEERING.md; it supplies jsonschema for the Snapshot contract check.
set -eu

ROOT=$(git rev-parse --show-toplevel)
PY=${1:-"$ROOT/.venv-planning/bin/python"}
OUT="${TMPDIR:-/tmp}/cocurrent-cmp01-out"

cd "$ROOT"
node --test apps/companion/proof/test/capture.test.mjs \
  apps/companion/proof/test/safety.test.mjs \
  apps/companion/proof/test/eligibility.test.mjs \
  apps/companion/proof/test/recapture.test.mjs \
  apps/companion/proof/test/consistency.test.mjs \
  apps/companion/proof/test/scheduler.test.mjs \
  apps/companion/proof/test/unchanged.test.mjs \
  apps/companion/proof/test/submodule.test.mjs
"$PY" apps/companion/proof/validate_snapshot.py \
  "$OUT/session.a.snapshot.json" "$OUT/session.b.snapshot.json"
