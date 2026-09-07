# Purpose
Coordinator-owned server-readiness integration evidence and bounded follow-up assignments.

## Run / test
From repository root: `git diff --check` and `python3 scripts/validate_pack.py`.

## Debug
Read INTEGRATION.md for the tested source and evidence boundaries. Agent reports remain additive in reports/server-readiness.

## Landmines
Server work only. No UI/custom tasks, invented approval, peer checkout writes, destructive cleanup or unverified deployment claims. GitHub main is the consolidated baseline; concurrent agents retain isolated worktrees.

## Last updated
2026-09-07
