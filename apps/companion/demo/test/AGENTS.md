# Purpose
Real Chokidar demo publication tests in disposable Git worktrees, with labelled async gates for lifecycle controls.

# Run / test
From the repository root: `pnpm --filter @cocurrent/companion test:demo`.

# Debug
Await observed publications with bounded waits. Always release held callbacks during test cleanup.

# Landmines
These tests inject sequencing and do not prove durable transport or native delivery. Preserve participant source and test both stop call orders and different handles.

# Last updated
2026-09-07
