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

## Attempt ordering
`src/attempts.ts` is the internal store behind `AttemptOrdering`. It is NOT wired to any
route. Ordinals are allocated per project inside one transaction that locks
`project_attempt_cursor` with `SELECT ... FOR UPDATE`; the attempt row and the
current-attempt pointer are written together. A redelivered dispatch (same request id, same
resolved input) returns the same attempt; a retry of the same candidate is a new dispatch and
a new ordinal. Gaps are expected: a losing race discards the ordinal it reserved, and only
monotonicity of committed allocations is guaranteed.

## Dispatch preparation
`src/dispatch.ts` persists a validated RunnerJob plus a pending-dispatch record atomically with
the attempt allocation, via `allocateWithin`'s hook. There is ONE allocator; never copy its
locking or replay rules into another module. `pending_dispatches` is not a state machine and has
no status column: presence means "prepared, never consumed", and the future worker will claim the
CURRENT dispatch with `SELECT ... FOR UPDATE SKIP LOCKED` and delete the row in the transaction
that records the attempt as running. Currentness is derived from
`project_attempt_cursor.current_attempt_id`, so a newer attempt supersedes an older pending row
with no update to that table. Validation proves the job's shape, never its provenance: snapshot
admission, membership resolution and approval storage remain unimplemented prerequisites.

Be precise about what the schema guarantees. The primary key stops a SECOND job row for an
attempt; `CHECK (job_digest = candidate_digest)` compares two digest COLUMNS and never hashes
the JSONB; the composite foreign key stops those four columns drifting apart. Having no UPDATE
method is an application restriction, not database-enforced immutability — a direct
`UPDATE runner_jobs SET job = ...` is accepted by PostgreSQL. The payload-integrity check is the
recomputation of `candidateDigest` from the stored job on every read.

`readCurrentDispatch` must stay ONE statement. Pending eligibility, current-attempt identity and
the stored job all come from the same snapshot; splitting it into a select-then-read pair was
defect D1 and returned a dispatch whose pending row had already been consumed.

## Deletion
`src/delete-cli.ts` (CC-021, migration 0022). `pilot_organizations`, `pilot_projects`,
`pilot_company_members`, `pilot_memberships` and `pilot_devices` are VIEWS that hide what is marked
deleted. **Taking access away (revoke, remove, lower) writes the `*_records` tables; giving or using
access goes through the views.** A write through a view silently skips what is marked, and an undo
brings it back. Operator commands and `infra/backup.sh` also read the tables. A migration that adds a column to a `*_records` table recreates its view. A
table whose rows must survive a purge gets a `PURGE_KEEPS` entry in `src/data-map.ts`. Accounts are
not a view: a route that lists or resolves accounts uses `NOT_DELETED` (`pilot/auth.ts`).

## Storage limits
`src/pilot/storage.ts` (CC-027): anything that stores bytes a customer can repeat without end asks `storage.admit` before (and outside any lock or transaction), and calls the taker only for bytes really new, then settles it. The count in memory is never persisted; a new store (table or directory) goes into `measure` too. Tests inject `freeBytes` and `now` (`startServer`'s third argument); never fill a disk.

## Data map
`src/data-map.ts` (CC-021) is the one list of tables: the operator export (`src/export-cli.ts`) reads it, the CC-023 fixture cleanup deletes by its order, and the operator expiry (`src/expire-cli.ts`) does not: it names its own few tables. A migration that adds a table adds its entry (`test/export.integration.ts` fails otherwise). A column whose name looks like a verifier's (`*_hash`, `*_secret`, `*code`, `*key`, …) is left out of exports until it is listed in `NOT_VERIFIERS`.

# Debug
- `GET /healthz` answers 200 whenever the process is up and touches no dependency.
- `GET /readyz` answers 503 with a per-check breakdown (config, database, migrations).
  `pilot-serve-cli.js` adds a `verification` check (started, not draining, `docker info`
  answers); it is 503 with
  `COCURRENT_COLLAB_VERIFICATION=off`. There the public port answers
  only `{ ready }`; the breakdown and `/metrics` are on the operator listener
  (`COCURRENT_OPERATOR_PORT`, CC-016).
  It is the first thing to read when the server is running but refusing work.
- `pilot-serve-cli.js` exits 2 before touching the database without exactly one of
  `COCURRENT_CHECKS_SOCKET` (the checks service, `checks-serve-cli.ts`, D07) or `COCURRENT_COLLAB_VERIFICATION=off`. Its E2E (shipped entry
  point, real Docker runner): `COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project e2e test/pilot-serve-verification.e2e.ts` (build first; about 30 s).
- Refusals are schema-valid failure envelopes, so `validateOperationResult` in a test will
  tell you whether a response is contract-correct.
- CC-016 (`src/operability.ts`): `pilot-serve-cli.js` writes one JSON line per request to
  stdout and nothing else (`reqId` = the `x-request-id` header and the envelope's `requestId`,
  route template, status, duration, error code; start-up text is on stderr), and serves
  `GET /metrics` (Prometheus text: requests, pool, readiness, verification queue, room
  freshness and exclusions) on the operator listener only. `src/probe-cli.ts` is the external
  synthetic probe. Signals, alert rules and dashboards: docs/OPERATIONS.md "Failure
  detection". Tests: `… vitest run --project integration test/operability.integration.ts
  test/pool.integration.ts` and `… --project unit test/operability.test.ts test/probe-cli.test.ts`.
- CC-023 (`test/pilot-load.capacity.ts`, `test:capacity` beside A46): the HTTP load driver for the
  shipped entry point. ONE action per invocation, `COCURRENT_LOAD_ACTION=seed|load|cleanup`; any
  `COCURRENT_LOAD_*` the action does not read is a refusal (`chooseAction`), so never leave one
  set. Seed and cleanup print the cluster first and confirm it by
  `COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER` (`pg_control_system()`; every database here is
  named `cocurrent`). Seed: `COCURRENT_LOAD_SEED_DATABASE_URL` + `COCURRENT_LOAD_CREDENTIAL_FILE`
  (adds `cc023:` tenants, never resets). Load: `COCURRENT_LOAD_ORIGIN` + the file + exactly one of
  `COCURRENT_LOAD_METRICS_ORIGIN` or `COCURRENT_LOAD_METRICS_COMMAND` (the operator listener).
  Cleanup: `COCURRENT_LOAD_CLEANUP_DATABASE_URL`; it deletes (HARD) only where no real organization
  exists, else retires in place (SOFT, no DELETE, no trigger change). HARD beside real tenants needs
  `COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE=1`, the identifier again in
  `COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER`, and the hash its dry run printed in
  `COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN`. The harness files typecheck through
  `tsconfig.test.json` (`typecheck` runs it); the rest of `test/` is not typechecked. Laptop
  rehearsal: `infra/capacity-rehearsal.sh <raw dir>` (`COCURRENT_CAPACITY_QUICK=1` for a smoke).
  Results and method: docs/CAPACITY.md.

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
- Integration test FILES share one database and several reset the schema, so they run with
  `fileParallelism: false` and each suite resets to a known state. A new suite that assumes
  it starts clean will pass alone and fail beside another.
- Never assert a fixed migration list in a test. Derive it from `readMigrations()`; three
  tests hard-coded `["0001"]` and broke the moment 0002 was appended.
- node-postgres returns BIGINT as a STRING because the range exceeds a double. Parse it and
  check `Number.isSafeInteger`; `Number("9007199254740993")` silently becomes ...992 and
  compares equal to its neighbour.
- An unexpected database error inside a transaction PROPAGATES rather than becoming an invented
  typed problem. Only the unique violation (replay) and the foreign-key violation
  (PROJECT_NOT_FOUND) are translated. A test that injects a constraint should assert the throw
  and then assert that nothing survived.
- `policyVersion` is pinned to "0.2.0" by `runnerJobProblems`, so it can never serve as a
  "different but still valid job" fixture.
- Never assert equality on the whole migration list, in any test file. Compare a PREFIX. Two
  test files have now had to be corrected for exactly this.
- A pilot context read (current, preview, session staleness) must run inside `inSnapshot`
  (`src/pilot/project-routes.ts`): separate `pool.query` calls let a concurrent publish land
  between statements, so a receipt names one revision while the content carries another
  (`test/pilot-context-order.integration.ts`, D1). Membership role and generation are re-read
  inside the same snapshot.
- `context.prepared` may replace the recorded prepared delivery only when the issued delivery's
  `(member_generation, context_revision)` is not older in either component; arrival order never
  decides (D2). Any route that changes `task_role` or `authority` must bump `generation`.

- A lost database connection is an 'error' EVENT (on the pool when idle, on the client when
  checked out mid-transaction). Unhandled, it exits the process, which turned a database outage
  into a crash instead of a 503. `createPool` absorbs both; never build a `pg.Pool` elsewhere,
  and give any separate `pg.Client` an error listener BEFORE `connect()` (ownership.ts does: a
  reset during its lock query exited the process). The pool bounds statements on the SERVER
  (15 s `statement_timeout`, 60 s `idle_in_transaction_session_timeout`); migrate() lifts the
  statement bound. Never add a client-side `query_timeout`: pg keeps the timed-out session open
  mid-transaction and the pool hands it to the next borrower. A transaction helper ends with
  `broken = await rollback(client)` in its catch and `client.release(broken)` in its finally
  (`test/rollback.test.ts` checks every one).
- A room whose ownership session is lost keeps its dead scheduler (`ownership_lost`, never
  restarted) as a visible record (`CollabVerification.states()`, the
  `cocurrent_verification_rooms` gauge; not readiness); its entry is dropped, and a backoff
  timer or the next touch acquires the lock again once the dead one's last cycle has unwound.
  A lost room that closed is forgotten. Each run has its own private directory, removed when
  the run ends.
- Telemetry (logs, `/metrics`, probe output) carries route TEMPLATES (`req.routeOptions.url`),
  never `req.url`, and no id as a metric label. Fastify's request logging stays off
  (`createOperability`): its "route not found" line prints the raw URL. Log messages pass the
  `logMethod` gate (errors become a code or name; anything not a plain phrase is withheld), so
  never put a value in a message: put bounded fields in the object. The sentinel tests in
  `test/operability.integration.ts` and `test/operability.test.ts` fail if any regresses.
- Never add a route that reveals totals, ids or readiness detail to the public listener: it is
  what a proxy routes. Operator-only routes go on the operator listener (`register`).

- Migration 0016: `pilot_memberships` is a VIEW of current rows in `pilot_membership_records`. Read and write memberships through the view; alter columns on the records table; never hard-delete a membership (room, delivery and proposal history reference it). Remove with `removeMembership`, re-add with `addMembership` (company/members.ts), which restores the same record.
- PM and admin notes never refuse a context (owner decision 2026-11-26; it replaces company-dashboard ruling 5.2). `buildContextBundle` fits the newest whole notes into what the approved context leaves (of `PILOT_RENDER_LIMIT_CHARS`, or of a smaller `cap`), newest first and stopping at the first that does not fit, under one count line, and lists the rest in `omittedOptionalItems`, so `bundleHash` covers what was left out. Only approved records and knowledge refuse with CONTEXT_TOO_LARGE. In a room the cap is what the stable text (approved records or knowledge, task context, room state) leaves after `MESSAGE_RESERVE`, which messages, offers and plan steps are guaranteed (`stableContext`, collab/AGENTS.md); nothing about notes is mandatory, so when not even the heading and the count line fit, the section is left out whole. `GET /context/current` must read `stableContext`, never build its own bundle: the connector reports `context.prepared` only when its hash equals the delivered one. Retiring (`retired_at`, migration 0019) is a browser act of a project PM: any PM's or admin's note of the project whatever it targets, another PM's included (a PM's note lists in the browser show them all); never an engineer's share, never by a device. A retired note is out of delivery and both note lists; the row stays and cannot be restored yet.

- CC-021: `src/pilot/credential-gate.ts` is a preHandler on the whole `/pilot/v1` scope and refuses
  written text holding a blocking credential. It scans only a caller that `resolveCaller` (auth.ts)
  finds, so an unsigned request costs no scan; a write route that needs no sign-in goes on
  `ANONYMOUS_WRITES` with `bodyLimit: ANONYMOUS_BODY_LIMIT`. A route that legitimately carries a secret goes on its
  exemption list; `test/credential-gate.test.ts` probes every write route and fails otherwise. An
  encapsulated scope with its own error handler must render the thrown `PilotError`
  (`collab/operations.ts`), or the refusal becomes a 500.

- One browser, one cookie, many tabs: the dashboard names the account it shows (`x-cocurrent-account`) and `requireBrowserUser` answers CONFLICT `ACCOUNT_CHANGED`, before anything is written or counted, when the cookie is someone else's. A new way to read the session cookie must go through it. No header, no check.

# Last updated
2026-12-26
