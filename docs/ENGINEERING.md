# Engineering implementation contract

## Current state
This planning baseline has no product package.json, dependencies, application binaries, database migrations or passing product tests. The Python planning validators and Git proof are available now. FND-01 creates the executable workspace. Do not claim planned commands already work.

## Target toolchain
Node 24 LTS, pnpm 10, TypeScript strict ESM, Vitest for logic/integration tests, Playwright for the dashboard, PostgreSQL 17, Fastify, pg-boss, SQLite, official MCP TypeScript SDK, React/Vite, Chokidar.
FND-01 resolves compatible exact patch versions from official package metadata, records them in evidence/toolchain.json, commits one pnpm-lock.yaml and pins the CI/runner image digest. No independent lockfiles. Other owners send dependency requests to aditya.
Node 26.3.0 is installed on the planning machine; this observation does not validate Node 24 runtime behavior. Do not change the machine default to satisfy the plan.

## Package map
apps/server -> @cocurrent/server
apps/companion -> @cocurrent/companion
apps/runner -> @cocurrent/runner
apps/web -> @cocurrent/web
packages/contracts -> @cocurrent/contracts
packages/adapters -> @cocurrent/adapters
packages/analysis -> @cocurrent/analysis
Root workspace includes all seven packages and fixtures.
aditya owns all package.json files, tsconfig root, lint config, pnpm workspace/lock and migrations. Package source ownership stays with the assigned agent.

## Required commands after FND-01
From repository root:
- pnpm install --frozen-lockfile
- pnpm lint
- pnpm typecheck
- pnpm test:unit
- pnpm test:integration
- pnpm test:e2e
- pnpm build
- pnpm dev:server
- pnpm dev:web
- pnpm dev:companion
- pnpm dev:runner
- pnpm demo:setup
- pnpm demo:verify
- pnpm ccl --help
- pnpm --filter @cocurrent/server admin:init
Available now:
- python3 scripts/validate_pack.py
- python3 scripts/probe_git.py
- git diff --check

Root scripts must fail on zero discovered test files for required suites. No blanket --passWithNoTests. A package without tests is marked incomplete until its assigned work adds them. Integration/E2E are explicit network-capable local tests; unit tests have network blocked.

## Proposed CLI surface to implement
pnpm ccl doctor: safe versions/capability report; never dump native provider config.
pnpm ccl join --project project-demo --task task-web --workspace /absolute/enrolled/path: validate binding and start observation.
pnpm ccl status: local freshness and latest snapshot.
pnpm ccl sync: retry pending synchronization.
pnpm ccl adapter install --provider claude-code --dry-run: display owned project-local changes.
pnpm ccl adapter install --provider codex --dry-run: separate provider integration.
pnpm ccl adapter uninstall --provider claude-code: restore only owned entries after explicit invocation.
pnpm ccl checkpoint: write current non-secret diagnostic snapshot.
admin:init reads reviewed local operator configuration from .cocurrent-local/operator.json and provisions project/tasks/epoch/contracts/group. Secrets are generated into a private 0600 credential file, never stdout; print only its path. Development source examples contain no credentials.

## Development defaults
API 127.0.0.1:4310, web 127.0.0.1:4311, Unix socket per local runtime root. Explicit port collision errors; never kill unrelated processes.
Postgres local container is started explicitly by operator; each worktree's integration tests use a unique DB/schema and port where necessary.
Runtime paths: .cocurrent-local/ excluded from Git; within it snapshots/, logs/, state.sqlite and tmp/. Never stage runtime directories.
Logs use JSON with project/session/candidate IDs and durations; no code bodies, token values or environment dumps.

## Engineering rules
Validate unknown inputs at each trust boundary; generated static types do not replace runtime checks. Keep browser types separate from Node modules. Use argument arrays with shell:false for subprocess execution. Bound process output and terminate the whole job container on timeout.
Use dependency injection only where needed for clock/storage/process test seams. Avoid a generic orchestration framework.
Each agent owns tests for its behavior. aayush owns the cross-component integration scenario, not all quality.
Do not modify an acceptance test merely to make implementation pass; request a contract change if the test is wrong.

## Product build sequence
FND-01 freezes contracts/tooling. W0 proofs operate in isolated assigned folders and can run with minimal standard tooling. W1 code consumes accepted interfaces. Integration follows accepted SHAs, not branch names that can move. W2 validates and hardens actual composition.
