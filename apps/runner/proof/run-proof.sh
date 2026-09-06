#!/bin/sh
# RUN-01 proof runner. Offline, synthetic repositories only, no Docker.
# Usage: apps/runner/proof/run-proof.sh [python-interpreter]
# Default interpreter is this worktree's planning virtual environment; it
# supplies jsonschema for the Snapshot parity gate.
set -eu

ROOT=$(git rev-parse --show-toplevel)
PY=${1:-"$ROOT/.venv-planning/bin/python"}

cd "$ROOT"
node --test apps/runner/proof/assembly.test.mjs apps/runner/proof/admission.test.mjs \
  apps/runner/proof/layout.test.mjs apps/runner/proof/modes.test.mjs \
  apps/runner/src/process-supervisor.test.mjs apps/runner/src/supervisor-lifecycle.test.mjs \
  apps/runner/src/trusted-inventory.test.mjs apps/runner/src/inventory-race.test.mjs \
  apps/runner/src/materialize-tree.test.mjs apps/runner/src/materialize-boundaries.test.mjs \
  apps/runner/src/prepare-input.test.mjs apps/runner/src/demo-runner.test.mjs
"$PY" apps/runner/proof/schema_parity.py
