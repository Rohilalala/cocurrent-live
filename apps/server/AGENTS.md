# Purpose
The coordination API: HTTP boundary, configuration, PostgreSQL pool, migration harness and
the health/readiness distinction. As of FND-01 it validates and refuses every operation;
the coordination transactions themselves land with FND-02.

# Ownership
Aditya. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From the repository root:
- `pnpm --filter @cocurrent/server build`
- `pnpm --filter @cocurrent/server test` (offline; no database, no network, no containers)
- `pnpm test:integration` requires COCURRENT_TEST_DATABASE_URL pointing at a dedicated,
  empty, disposable database. Unset, the suite FAILS rather than reporting a pass.
- `COCURRENT_DATABASE_URL=... pnpm migrate` applies pending migrations; exit 2 means no
  database was configured, exit 1 means a migration failed.
- Local database: `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d`

# Debug
- `GET /healthz` answers 200 whenever the process is up and touches no dependency.
- `GET /readyz` answers 503 with a per-check breakdown (config, database, migrations).
  It is the first thing to read when the server is running but refusing work.
- Refusals are schema-valid failure envelopes, so `validateOperationResult` in a test will
  tell you whether a response is contract-correct.

# Landmines
- Never return ok:true from an unimplemented operation. CAPABILITY_MISSING is the honest
  answer; a stub that returns business data would be indistinguishable from a real pass.
- A present bearer token is NOT treated as authenticated. There is no credential store
  until FND-02; only the absence of a token can be answered today.
- migrations/*.sql are append-only. The harness records a checksum and refuses to run when
  an already-applied file changed. Add a new file, never edit an old one.
- Readiness details are deliberately coarse (`error code XXXXX`); never widen them to
  include a connection string, host or query.
- Nothing here may log a request body, header or connection string (docs/SECURITY.md).

# Last updated
2026-09-06
