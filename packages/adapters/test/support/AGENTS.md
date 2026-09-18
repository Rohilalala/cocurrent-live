# Purpose
Test-only support for real-process ordering tests: a child-side `gate(name)` that blocks until the parent releases it, and a parent controller that waits for gates, releases them, and stops, resumes or kills the child. Nothing here is imported by `src/`.

# Run / test
From the repository root: `corepack pnpm --filter @cocurrent/adapters exec vitest run test/process-gates.test.ts` (the harness self-test). No database, no network.

# Debug
A child that reaches a gate writes `<gate dir>/<name>.reached` (its pid); the parent releases it by creating `<name>.release`. An unreleased gate exits the child with status 3 and `gate <name> was not released` on stderr after `COCURRENT_TEST_GATE_TIMEOUT_MS` (default 10 s), so a broken schedule fails instead of hanging.

# Landmines
- Production code never reads `COCURRENT_TEST_GATE_DIR`. Code under test takes an optional checkpoint callback, and only test child scripts pass `gate` into it.
- Children write their observable output with `fs.writeSync(1, …)`: on macOS a pipe-backed `process.stdout` is asynchronous, so a `SIGKILL` could otherwise drop a line the test depends on.
- A negative assertion ("the child did not advance") needs `settle()` first, or it passes before the child had any chance to be wrong.
- `dispose()` every child in `afterEach`; a stopped child left behind holds its locks and files.

# Last updated
2026-09-18
