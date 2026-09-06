# Engineering workflow and executable commands

## Available in this planning foundation
From repository root:
```sh
python3 scripts/validate_pack.py
python3 scripts/simulate_graph.py
git diff --check
```
Full JSON Schema validation requires a local virtual environment:
```sh
python3 -m venv .venv-planning
.venv-planning/bin/python -m pip install -r requirements-planning.txt
.venv-planning/bin/python scripts/validate_schemas.py
```
Installing dependencies uses the network; tests themselves are offline. Do not share this virtual environment between worktrees. The Git primitive probe runs only synthetic local source and reports its evidence separately: `python3 scripts/probe_git.py`. It is not a product end-to-end test.

## FND-01 bootstrap deliverables
Aditya creates the pnpm workspace, exact Node/package-manager version files, root manifests/lockfile, packages/contracts generation, baseline tsconfig, formatting/lint configuration, isolated test configuration and migration harness. Publish a root README with the exact successful bootstrap commands and update this document with actual package names. All five owners review narrow interfaces before W1. Do not let four agents concurrently edit the lockfile to bootstrap their own conflicting versions.

Required scripts after bootstrap: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:contracts`, `pnpm test:integration`, `pnpm build`. tests must be offline by default; real Docker/native-host integration tests opt in explicitly and report prerequisite absence as not_run. A mock native host cannot satisfy client compatibility. Changes to command names require contract review and prompt/doc updates.

## Implementation standards
Use strict TypeScript and ESM. Parse unknown external input at boundaries using shared runtime schemas; do not silence errors with any or casts. Keep deterministic context/analysis functions independent of I/O. Use parameterized SQL and explicit transactions; argv subprocess execution with timeouts; injected clocks for meaningful expiry tests; bounded output and cancellation. Log correlation IDs instead of raw payloads.

Tests target observable invariants: stale results never become current, replay is idempotent, graph dependencies are complete, user Git state remains untouched, and unauthorized operations fail. Avoid tests that simply mirror private function implementation. Never leave fake success behavior on the production path. Document each not-yet-integrated boundary and return a real error until its owner lands.

## Shared-laptop discipline
Each worktree has its own node_modules, .env, build output, logs and local state. pnpm's content-addressed cache may be shared through normal package-manager behavior; do not symlink writable package node_modules across worktrees. Git worktrees share repository objects and refs, so branch names must differ. Avoid concurrent maintenance/rebase/reset commands against the shared clone. Each agent may commit only its own branch and must not alter the other's worktree.

## Review definition
A ticket is ready for review when assigned behavior exists, tests show the required invariants, changed paths match ownership, schemas remain compatible, no secrets/generated runtime data are tracked, memory is current and an exact source commit is available. READY_FOR_REVIEW does not mean integrated, released, human accepted or production tested. See coordination/PROTOCOL.md.

Planning dependency portability: install requirements with the same Python interpreter that runs the validator. Reusing a dependency directory built for a different Python ABI can fail on compiled dependencies even when jsonschema is present. The --dependency-dir option is for compatible preinstalled dependencies only.
