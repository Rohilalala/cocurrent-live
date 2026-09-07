# Purpose
Holds Aditya 2's server-readiness test evidence: REPORT.md and REPORT.json for the bounded
repository-scale/capture/assembly/execution matrix run against an explicitly labelled integration
candidate. This directory is evidence only; it owns no runtime code.

# Ownership
Aditya 2. Owned test/source changes for this assignment live in apps/runner/** and apps/companion/**.
Server, demo launchers, adapters, contracts, shared schemas and root files are NOT editable here.

# Run / test
Gates exercised for this report, from the worktree root, with Node 24.20.0, pnpm 10.11.0 and Docker on PATH:
`pnpm install --frozen-lockfile`, `pnpm build`, `pnpm --filter @cocurrent/runner test`,
`pnpm --filter @cocurrent/companion test`, `pnpm --filter @cocurrent/runner typecheck`, `pnpm lint`.
Local-only probes and generated synthetic fixtures live in `.cocurrent-local/server-readiness/`, which is
ignored and never committed.

# Debug
Read REPORT.md for command/exit/duration and per-case expected-vs-observed. Failures carry a minimal
repro. Actual HTTP/DB/container evidence is labelled separately from injected seams; skipped and
not_run are kept distinct from passed.

# Landmines
`@cocurrent/companion` `typecheck` is a NO-OP: it runs `node -e console.log(...)` and exits 0 with zero
static checking. Never cite it as static verification.
Root `pnpm test` reaches real Docker through `apps/runner`'s own `demo-runner.test.mjs`, not through
server integration; the server `unit` project is offline by construction and `integration` is opt-in.
`apps/runner/src/demo-runner.test.mjs` resolves fixtures from a HARDCODED ABSOLUTE PATH outside this
repository and SKIPS when the image or that path is absent. A skip is not a pass; assert the skip count.
Generated load fixtures are infrastructure probes only. They are not a realistic coding benchmark and
never token-savings evidence.
Never target a discovered existing database URL or a demo runtime database; integration suites DROP SCHEMA.

# Last updated
2026-09-07
