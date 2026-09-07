# Purpose
The LOCAL PILOT SERVICE launcher. `start.mjs` is the deployment unit for the bounded local
pilot: it composes the existing demo runtime, the context/status/events surface and same-service
health/readiness into one supervised foreground process.

# Ownership
aditya-1. `demo/launch.mjs` is a REFERENCE and belongs to the demo path; do not rewrite it here and
do not edit `demo/prepare.mjs`, `demo/prepare-native.mjs` or `demo/connected-mac-test.mjs`.

# Run / test
    node demo/service/start.mjs --config <absolute prepared-config.json>

Foreground only. There is no installer, no login service and no supervisor shipped: the
supervised-process contract is documented in `infra/server-readiness.md`. Requires
`pnpm build` first, because it imports built `dist/` output.

Real service integration: `node demo/service/integration.mjs .cocurrent-local/main-check/database-url`.
The argument must name a private URL file for an explicitly dedicated test database. This test
creates a fresh synthetic project and retained runtime tree; it runs real watchers and Docker,
checks pass/fail/repair, doctor and graceful restart, and never invokes a native model.

# Debug
- `GET /healthz` on the same port means the process is alive and nothing else.
- `GET /readyz` is the real answer: database, migrations, bootstrap identity, worker ownership,
  capabilities and blob storage. `setup_required` is distinct from `ready` and from `not_ready`.
- A second instance for the same project refuses with `PROJECT_ALREADY_OWNED` and names the
  holding pid. That is correct, not a bug.

# Landmines
- ONE service per project. Ownership is a PostgreSQL session-scoped advisory lock; losing that
  connection must stop scheduling immediately. Never "recover" by assuming ownership is still held.
- Loopback literal `127.0.0.1` only. Never bind a LAN address; this is one operator, one project.
- The token is a single owner-only local credential, not per-user auth. Rotation requires a
  restart; there is no hot rotation. Never print it.
- This launcher must not execute user application code on the host and must not invoke a model.
- At-least-once execution with idempotent persisted results is the honest guarantee. Do not claim
  exactly-once after a crash.

# Last updated
2026-09-07
