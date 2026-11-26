# Purpose
Test-only support for real-process ordering tests: a child-side `gate(name)` that blocks until the parent releases it, and a parent controller that waits for gates, releases them, and stops, resumes or kills the child. `delivery-child.mjs` (M5) runs the BUILT `dist/session-store.js` exactly as a hook does and pauses only at the checkpoints named in `COCURRENT_DELIVERY_CHILD.pause` (others are only marked reached); its `partialBytes` option writes only that many output bytes and then SIGKILLs itself (a partial write, A63). Nothing here is imported by `src/`.

# Run / test
From the repository root: `corepack pnpm --filter @cocurrent/adapters exec vitest run test/process-gates.test.ts` (the harness self-test). No database, no network. The delivery child is driven by `apps/server/test/collab-delivery.integration.ts` (needs `corepack pnpm build` and `COCURRENT_TEST_DATABASE_URL`).

# Debug
A child that reaches a gate writes `<gate dir>/<name>.reached` (its pid; the delivery child adds its stdout byte count); the parent releases it by creating `<name>.release`. An unreleased gate exits the child with status 3 and `gate <name> was not released` on stderr after `COCURRENT_TEST_GATE_TIMEOUT_MS` (default 10 s), so a broken schedule fails instead of hanging.

# Landmines
- Production code never reads `COCURRENT_TEST_GATE_DIR`. Code under test takes an optional checkpoint callback, and only test child scripts pass `gate` into it.
- Children write their observable output with `fs.writeSync(1, …)`: on macOS a pipe-backed `process.stdout` is asynchronous, so a `SIGKILL` could otherwise drop a line the test depends on.
- A negative assertion ("the child did not advance") needs `settle()` first, or it passes before the child had any chance to be wrong.
- A gate marker can reach the parent before the child's stdout bytes do. Read a paused child's output with `stdoutAt(gate)` (the delivery child writes `<pid> <stdout bytes>` into every marker); read a killed child's output after its exit.
- `dispose()` every child in `afterEach`; a stopped child left behind holds its locks and files.
- The delivery child imports `dist/`: rebuild after changing `src/session-store.ts`, or a test silently runs the old code (the M5 mutation script rebuilds before and after each mutation).
- Crash-recovery tests must assert the rendered CONTENT (a notice line, the stored binding identity), not only vectors, fences or a repeat label: the M5 review found a recovery that repeated the right vector but lost a notice.
- Observations that a mutation must be able to break (lock held, gate not reached) are recorded while the schedule is paused and asserted after the ordering assertion, so a mutation fails on the defect itself (M5 A21).

# Last updated
2026-11-26
