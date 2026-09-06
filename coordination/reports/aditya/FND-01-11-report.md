# FND-01-11 — durable preparation of runner dispatches

From: aditya · branch `agent/aditya/w0` · foundation `460da9252808ad564384b509b48eef2218b08c5c`
Status: **READY_FOR_REVIEW.** Self-checked, not self-accepted.

**Tested implementation `0be8c3e9bcbda50c681bf6dcb6d191034ece143c`** · docs
`25c96469744156622bdc29d5ced7a953fa70f99c` (documentation only, every source file byte-identical).
Resumed clean at `357ec204f7f7cace42f9b326243306b8ff97bf5b`; nothing reset, no newer or
dirty work discarded, reports 01–10 preserved. Attempt allocation was not redone and no decided
identity or coverage policy is reopened.

---

## What was built

`apps/server/src/dispatch.ts` — internal, not re-exported, not routed.

```ts
prepareDispatch(pool, { projectId, requestId, job }): Promise<
  | { ok: false; problems }
  | { ok: true; dispatch: PreparedDispatch; replayed: boolean }>

readDispatch(pool, projectId, attemptId): Promise<{ ok; dispatch: PreparedDispatch | null }>
readCurrentDispatch(pool, projectId):    Promise<{ ok; dispatch: PreparedDispatch | null }>
prepareDispatchProblems(value: unknown): BoundaryProblem[]

interface PreparedDispatch {
  attempt: PersistedAttempt; job: RunnerJob; jobDigest: string;
  current: boolean; preparedAt: string;
}
```

### Migration `0003_runner_jobs.sql` (append-only; `0001` and `0002` untouched)

```sql
CREATE UNIQUE INDEX attempts_identity_key
  ON attempts (attempt_id, project_id, candidate_digest, ordinal);

CREATE TABLE runner_jobs (
  attempt_id        TEXT PRIMARY KEY REFERENCES attempts (attempt_id) ON DELETE RESTRICT,
  project_id        TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  candidate_digest  TEXT NOT NULL CHECK (candidate_digest ~ '^[a-f0-9]{64}$'),
  ordinal           BIGINT NOT NULL CHECK (ordinal > 0 AND ordinal <= 9007199254740991),
  job               JSONB NOT NULL,
  job_digest        TEXT NOT NULL CHECK (job_digest ~ '^[a-f0-9]{64}$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (job_digest = candidate_digest),
  FOREIGN KEY (attempt_id, project_id, candidate_digest, ordinal)
    REFERENCES attempts (attempt_id, project_id, candidate_digest, ordinal)
);

CREATE TABLE pending_dispatches (
  attempt_id  TEXT PRIMARY KEY REFERENCES runner_jobs (attempt_id) ON DELETE RESTRICT,
  project_id  TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  ordinal     BIGINT NOT NULL CHECK (ordinal > 0 AND ordinal <= 9007199254740991),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

`attempt_id` as the primary key of `runner_jobs`, with no UPDATE path in the repository, is what
stops a later caller substituting a different job under a prepared attempt. The composite foreign
key makes the database — not the code that happens to write both rows — guarantee that the job's
project, candidate and ordinal agree with its attempt.

### One allocator, extended rather than copied

`allocateWithin(pool, request, hook?)` is the existing allocator with an optional hook that runs
**inside** the transaction, after the attempt row and the pointer update exist and before COMMIT.
Returning problems rolls the whole thing back. `allocateAttempt` is that function with no hook, so
its locking, replay and concurrency guarantees are unchanged — its 52 integration tests passed
unmodified immediately after the refactor and again at HEAD.

### Replay identity is the shared helper, not a new hash

The allocator's request digest is the canonical hash of the **normalized** job, which is exactly
`candidateDigest(job)`. So "same request, different input refuses" is precisely "same request id,
different job refuses", with no separate notion of input and no second candidate hash. A
redelivery whose participants arrived in a different order still replays, because the normalized
pre-image is order-independent.

---

## The unresolved upstream prerequisite, stated plainly

`runnerJobProblems` proves the job is well-formed and self-consistent. **It does not prove its
facts came from approved storage.** Nothing here authenticates a requester, confirms project
membership, resolves a `manifestHash` to a snapshot actually captured in this project, verifies a
resolved manifest's own hash, or confirms epoch and baseline agreement. A caller can hand this
boundary a syntactically perfect job describing snapshots that never existed and it will be
persisted. That is documented at the top of the module, not glossed.

**How the future worker consumes this.** `pending_dispatches` has no status column, no retry
counter and no second queue; nothing was installed. A row means "prepared, never consumed". The
worker will read the current dispatch, take it with `SELECT … FOR UPDATE SKIP LOCKED`, and delete
the row in the same transaction that records the attempt as running.

**Reading is not a lease.** `readCurrentDispatch` answers for the instant it ran. Before
executing, the worker must re-read the dispatch and the pointer inside its claiming transaction
and abandon a row that is no longer current. Before applying evidence, the apply transaction must
re-resolve the current source and attempt and re-read each persisted failure's version. Neither
transaction exists.

---

## Evidence — real PostgreSQL

A **newly created disposable database**, separate from the previous slices'. The development
database was not used, nothing was reset and no volume was touched.

`pnpm test:integration` — exit 0, **82 tests** (31 new dispatch, 51 pre-existing attempts and
migration/readiness).

| Required proof | Result |
|---|---|
| Allocation + job + pending record | ordinal 1, cursor points at it, counts `{attempts:1, jobs:1, pending:1}`, `current: true` |
| Concurrent duplicate submission → one logical dispatch | 12 parallel identical calls → one attempt id, one of each row, cursor at 1 |
| Conflicting replay refuses | 5 differing-job cases each `REQUEST_ID_REUSED`; counts unchanged |
| Same candidate, new request → distinct retry | new attempt id, ordinal +1, same candidate digest, `{attempts:2, jobs:2, pending:2}` |
| Transaction failure leaves nothing partial | injected CHECK on `runner_jobs` → throws → `{attempts:0, jobs:0, pending:0}`, cursor points nowhere, **and the next preparation still starts at ordinal 1** |
| Cross-project isolation | same request id in two projects → two dispatches, each ordinal 1; neither reads the other's dispatch or current dispatch |
| Survives a new pool/process | fresh pool reads the dispatch and its job, and a redelivery through it still replays to the same attempt |
| Tampered / mismatched job identity refuses | see below |
| Old pending attempt becomes noncurrent | older row still readable with `current: false`; `readCurrentDispatch` returns the newer; `isCurrentAttempt` agrees with `STALE_ATTEMPT` |
| Existing allocator and migration/readiness intact | 51 pre-existing integration tests unchanged and passing |

**Job identity cannot be substituted** — four separate gates proven: a second `runner_jobs` row
for the same attempt is rejected; `UPDATE job_digest` is rejected by the CHECK; `UPDATE
candidate_digest` or `ordinal` is rejected by the composite foreign key; and editing only the
JSONB payload — which no constraint can catch — is refused at read with `JOB_IDENTITY_MISMATCH`,
because `candidateDigest` is recomputed from the stored job rather than trusted. A stored job that
stops validating is refused with every problem prefixed `stored job:`.

Also proven: no attempt ever exists without its job and pending record (a left-join orphan check
after 8 concurrent preparations returns 0), and `prepareDispatch` refuses to adopt a bare attempt
allocated by a different caller under the same request id.

### Migration and readiness regression, clean database

```
/readyz before: 503
applied: 0001_projects.sql, 0002_attempts.sql, 0003_runner_jobs.sql | latest: 0003
/readyz after:  200 ready
re-migrate: []      ← idempotent
```

### Two test defects of my own, found and fixed

1. I asserted a "different policy version" would be a conflicting replay. It is not:
   `runnerJobProblems` pins `policyVersion` to `0.2.0`, so that job is refused at shape
   validation and can never reach the replay comparison. The case was invalid test data; removed.
2. I asserted the injected-constraint failure would return `ok: false`. It throws — the allocator
   deliberately translates only the unique violation (replay) and the foreign-key violation
   (`PROJECT_NOT_FOUND`) and rethrows anything else rather than inventing a typed problem for an
   unknown database error. I kept the convention and fixed the test to assert the throw **and**
   that nothing survived, which proves the actual requirement better.

And two frozen-constant defects I caught in my own new tests before they could rot: I had
reintroduced the exact `["0001", "0002"]` equality check that broke three tests last slice, in two
files. Both now compare a prefix. That landmine is now in the server guide.

---

## Commands and exits

Node 24.20.0, pnpm 10.11.0, own `node_modules`.

| Command | Exit | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Lockfile unchanged; no root dependency added, no pg-boss installed |
| `pnpm build` | 0 | `tsc -b`, both packages |
| `pnpm typecheck` | 0 | No type errors |
| `pnpm lint` | 0 | `oxlint --deny-warnings`, zero warnings |
| `pnpm format:check` | 0 | Prettier clean |
| `pnpm test` | 0 | **445 offline tests**, up from 425: 364 contracts unchanged + 81 server |
| `pnpm test:integration` | 0 | **82 tests** against a real disposable PostgreSQL 17.6 database |
| Migration + readiness regression | 0 | 503 → three migrations → 200 ready → idempotent |
| Route safety probe against `dist/` | 0 | `501 CAPABILITY_MISSING` / `404 NOT_FOUND`, no `ok:true` |
| `python3 scripts/validate_pack.py` | 0 | `allPassed true` |
| `python3 scripts/simulate_graph.py` | 0 | Unchanged |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | `allPassed true`; no schema file changed |
| Real `AgentReport` validation of this report's JSON | 0 | `ok: true` |
| `git diff --check 460da925 HEAD` | 0 | No whitespace errors |
| Ownership check | 0 | `apps/server/**`, `docs/DATA-MODEL.md`, my reports/memory only |

`server.ts`, `index.ts`, `errors.ts`, `readiness.ts`, `config.ts`, `pool.ts`, `migrate.ts` and
`migrate-cli.ts` are byte-identical to `357ec20`, as are `packages/`, `specs/` and migrations
`0001`/`0002`. No public schema or enum change.

---

## Remaining execution, auth and provenance gates

1. **No worker.** Nothing claims or executes a pending dispatch; the claiming transaction with
   `FOR UPDATE SKIP LOCKED` is a later slice, and no queue library was installed.
2. **No provenance.** Validation proves shape, never that the job came from approved storage.
   Snapshot admission, membership resolution and approval storage are unimplemented.
3. **No authentication or session model.** A present bearer token is still not treated as
   authenticated; there is no credential store.
4. **The apply transaction does not exist**, so clearance decisions still have nowhere to be
   written, and the documented rechecks are unenforced.
5. **No evidence ingestion and no `Finding` mutation**; no public `Finding` field was added.
6. **Retention and cleanup** for `attempts`, `runner_jobs` and `pending_dispatches` are
   unproposed; rows accumulate.
7. Four disposable test databases now exist from this and prior slices, left in place because
   dropping them is a destructive action not authorised here.
8. Owner acceptance of the contracts interfaces remains outstanding; nothing is frozen.
