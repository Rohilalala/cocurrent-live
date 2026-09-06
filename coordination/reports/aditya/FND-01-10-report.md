# FND-01-10 — persistent server-assigned attempt ordering

From: aditya · branch `agent/aditya/w0` · foundation `460da9252808ad564384b509b48eef2218b08c5c`
Status: **READY_FOR_REVIEW.** Self-checked, not self-accepted.

**Tested implementation `258536d9114a8c83a35c5418c785b9640e3a2d7f`.** Resumed clean at
`8a2565aa25f4a8b9c8113a7747af6c4707df55d4`; nothing reset, no newer or dirty work discarded,
reports 01–09 preserved. C1's matcher fix was not redone and the complete-failed policy is not
reopened.

---

## What was built

An internal PostgreSQL-backed allocator and current-attempt store, so `AttemptOrdering` can come
from persisted server authority instead of a caller-invented value. It is **not** wired to any
route.

### Table shape — migration `0002_attempts.sql` (append-only; `0001` untouched, checksum `84f02c39…`)

```sql
CREATE TABLE attempts (
  attempt_id        TEXT PRIMARY KEY CHECK (attempt_id ~ '^att\.[0-9a-f]{32}$'),
  project_id        TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  candidate_digest  TEXT NOT NULL CHECK (candidate_digest ~ '^[a-f0-9]{64}$'),
  ordinal           BIGINT NOT NULL CHECK (ordinal > 0 AND ordinal <= 9007199254740991),
  request_id        TEXT NOT NULL CHECK (request_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  request_digest    TEXT NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX attempts_project_ordinal_key ON attempts (project_id, ordinal);
CREATE UNIQUE INDEX attempts_project_request_key ON attempts (project_id, request_id);
CREATE INDEX attempts_project_candidate_idx    ON attempts (project_id, candidate_digest);

CREATE TABLE project_attempt_cursor (
  project_id          TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE RESTRICT,
  last_ordinal        BIGINT NOT NULL DEFAULT 0
                      CHECK (last_ordinal >= 0 AND last_ordinal <= 9007199254740991),
  current_attempt_id  TEXT NULL REFERENCES attempts (attempt_id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((last_ordinal = 0) = (current_attempt_id IS NULL))
);
```

The safe-integer ceiling is a database CHECK, not only a repository rule, so it survives a caller
that never goes through this module.

### API shape — `apps/server/src/attempts.ts` (internal; not exported from the package index)

```ts
allocateAttempt(pool, { projectId, requestId, candidateDigest, input }): Promise<
  | { ok: false; problems }
  | { ok: true; attempt: PersistedAttempt; replayed: boolean }>

readAttemptOrdering(pool, projectId, attemptId): Promise<
  | { ok: false; problems }
  | { ok: true; ordering: { attemptId; ordinal; currentOrdinal } | null }>

isCurrentAttempt(pool, { projectId, candidateDigest, attemptId, ordinal }): Promise<
  | { ok: false; problems }
  | { ok: true; current: boolean; reasons }>

allocateRequestProblems(value: unknown): BoundaryProblem[]
newAttemptId(): string          // att.<32 hex>, also valid as a project-class identifier
MAX_ATTEMPT_ORDINAL             // Number.MAX_SAFE_INTEGER
```

`readAttemptOrdering` returns exactly the `{attemptId, ordinal, currentOrdinal}` shape
`decideFailureClearing` consumes. `input` is hashed with the shared `canonicalHash`, so the
replay digest is structural rather than key-order dependent.

### How allocation works

One transaction: create the cursor row if this project has never allocated (a
`SELECT ... FOR UPDATE` on a row that does not exist locks nothing and would let two first
allocations race), lock it, re-read the request id **under that lock**, insert the attempt, then
move the pointer. Concurrent allocations serialize on that row. There is no JavaScript counter,
no clock and no process-local mutex anywhere — none of those survives a second server process,
which is the whole point of the slice.

---

## Real PostgreSQL evidence

Run against a **newly created disposable database** on the existing local container. The
development database was not used, nothing was reset or deleted, and no volume was touched. Both
disposable databases are left in place rather than dropped, since deleting them is not authorised
here.

`pnpm test:integration` — exit 0, **52 tests passed** (30 new, 22 pre-existing).

| Required evidence | Result |
|---|---|
| Concurrent distinct allocations produce unique ordered committed ordinals | 24 parallel dispatches → exactly 1..24, no duplicates, cursor at 24, committed rows match |
| Simultaneous replay returns one attempt | 12 parallel redeliveries → one attempt id, one row, cursor at 1 |
| Conflicting request-body replay refuses | `REQUEST_ID_REUSED`, still one row |
| Same candidate, new request → new attempt | new attempt id, ordinal +1, same candidate digest |
| Two projects independent | same request id and identical input in both → two attempts, each ordinal 1; neither reads nor advances the other; a foreign attempt is `ATTEMPT_NOT_FOUND`, not current |
| Rollback leaves no partial pointer or attempt | hand-written allocation rolled back → one row, cursor unchanged |
| A new pool/process reads persisted state | fresh pool reads the ordering and continues at 2, not 1 |
| An older attempt becomes noncurrent | current → allocate → `STALE_ATTEMPT` |
| Ordinary successful controls | ordinal 1 with the pointer moved; monotonic 1..5; ordering read back; unknown attempt reported absent |

Extra controls: mixed load (8 distinct + 8 redeliveries of one) leaves the pointer naming the
highest committed attempt with exactly 9 distinct dispatches; `ORDINAL_MISMATCH` and
`CANDIDATE_MISMATCH` are refused even for the current attempt; malformed refs yield typed
problems; BIGINT reads back as an exact number.

Direct constraint probe, separate from the suite:

```
MAX_SAFE (9007199254740991)  ACCEPTED
MAX_SAFE + 1                 REFUSED (check constraint)
ordinal 0 / -5               REFUSED (check constraint)
proj.a ordinal 1 twice       REFUSED (attempts_project_ordinal_key)
proj.b ordinal 1             ACCEPTED          ← per-project scope
proj.a request r1 twice      REFUSED (attempts_project_request_key)
malformed attempt id         REFUSED
cursor with ordinal>0, NULL pointer  REFUSED
```

**Correction to my own first probe.** My initial duplicate-ordinal check was refused by
`attempts_pkey`, not the ordinal index — the throwaway id generator in that probe varied one hex
character. Re-probed with proper random ids; the table above is the corrected run. The suite's
own test always used `newAttemptId()` and was never affected.

### Migration and readiness regression, on a second clean database

```
/readyz before migrate: 503
applied: 0001_projects.sql, 0002_attempts.sql | latest: 0002
ledger:  0001_projects.sql, 0002_attempts.sql
/readyz after migrate:  200 ready
re-migrate applied: []      ← idempotent
```

---

## Two harness defects this migration exposed

Neither was caused by the new code; appending the first-ever second migration revealed both.

1. **The integration project ran its files concurrently against one database.** Both suites reset
   the schema, so one dropped tables the other was mid-way through using — 20 of my tests failed
   with `relation "attempts" does not exist` and a spurious `projects_pkey` duplicate. Fixed with
   `fileParallelism: false`, plus a reset in the new suite's `beforeAll` so file **order** cannot
   matter either (`migrate.integration.ts` deliberately applies synthetic ledgers).
2. **Three migration tests asserted a world where `0001` was the only file** — two expecting the
   applied ledger to equal `["0001"]`, and two fixtures literally named `0002_*` that now collide
   with `0002_attempts.sql`. Derived from `readMigrations()` and a `nextVersion()` helper instead.
   These were assertions of a constant that became wrong, not a behaviour change.

---

## API safety, untouched

`server.ts`, `index.ts`, `errors.ts`, `readiness.ts`, `config.ts`, `pool.ts`, `migrate.ts` and
`migrate-cli.ts` are byte-identical (`git diff --name-only 8a2565a` over them is empty), and
`attempts.ts` is not re-exported. Probed against the built server:

```
POST /v1/snapshots   501  CAPABILITY_MISSING
POST /v1/candidates  404  NOT_FOUND
POST /v1/context     404  NOT_FOUND
POST /v1/findings    404  NOT_FOUND
```

Nothing returns `ok: true`. The existence of this storage is not a reason for any route to start
answering differently, and no route was activated.

---

## Commands and exits

Node 24.20.0, pnpm 10.11.0, own `node_modules`.

| Command | Exit | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Lockfile unchanged; `pg` already present, no root dependency added |
| `pnpm build` | 0 | `tsc -b`, both packages |
| `pnpm typecheck` | 0 | No type errors |
| `pnpm lint` | 0 | `oxlint --deny-warnings`, zero warnings |
| `pnpm format:check` | 0 | Prettier clean |
| `pnpm test` | 0 | **425 offline tests**, up from 401: 364 contracts + 61 server (was 37) |
| `pnpm test:integration` | 0 | **52 tests** against a real disposable PostgreSQL 17.6 database |
| Direct constraint probe | 0 | Table above |
| Migration + readiness regression | 0 | 503 → migrate → 200 ready → re-migrate idempotent |
| Route safety probe against `dist/` | 0 | CAPABILITY_MISSING / NOT_FOUND, no `ok:true` |
| `python3 scripts/validate_pack.py` | 0 | `allPassed true` |
| `python3 scripts/simulate_graph.py` | 0 | Unchanged |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | `allPassed true`; no schema file changed |
| Real `AgentReport` validation of this report's JSON | 0 | `ok: true` |
| `git diff --check 460da925 HEAD` | 0 | No whitespace errors |
| Ownership check | 0 | `apps/server/**`, `docs/DATA-MODEL.md`, my reports/memory only |

No public wire field or enum was added; `specs/` is untouched. Contracts golden identity helpers
and clearance semantics are unchanged and still pass (364 contracts tests).

---

## Remaining integration gates

1. **Nothing consumes this yet.** No dispatcher calls `allocateAttempt`, and
   `decideFailureClearing` is still handed caller-supplied ordering. Wiring is a later slice.
2. **The apply transaction does not exist.** `isCurrentAttempt` answers for the instant it ran;
   the writing transaction must re-resolve the current source and attempt and re-read each
   persisted failure's version, and abandon any decision whose facts moved.
3. **Source revision, intent and profile resolution remain upstream** and are not implemented;
   `input` is hashed opaquely and this module does not know what a valid one contains.
4. **Execution provenance, auth, routes, the queue and evidence ingestion** are untouched and
   unimplemented.
5. **Clearance persistence and `Finding` mutation** are not started; no public `Finding` field
   was added.
6. Retention and cleanup for `attempts` are unproposed — rows accumulate.
7. Owner acceptance of the contracts interfaces (Aayush, Priyanshu, Satyam, Aditya 2, Aditya 3)
   is still outstanding; nothing is frozen.
