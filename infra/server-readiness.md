# Minimal local-server deployment plan

Scope: local Mac validation only. Windows/WSL2 portability is a **separate, unexecuted gate**.
Written from executed evidence against commit `b9fbde4` (see
`reports/server-readiness/aditya-1/REPORT.md`). This describes an integration candidate; it is not
an approved release.

## 0. The deployment unit (updated 2026-09-07)

**`node demo/service/start.mjs --config <prepared-config.json>`** is the LOCAL PILOT SERVICE and
the deployment unit. It composes the existing runtime, the context/status/events surface and
same-service `/healthz` + `/readyz` into one foreground process, enforces one owner per project,
resumes pending work on startup, and drains on SIGTERM.

One operator, one prepared project, loopback only. No LAN, no public listener, no multi-tenant
claim. `demo/launch.mjs` remains a reference and is unmodified.

**Lock / worker policy.** Exactly ONE active service per project, enforced across processes by a
project-scoped PostgreSQL **session advisory lock** held on a dedicated connection. A second
instance refuses with `PROJECT_ALREADY_OWNED` and names the holding pid, before it binds a port or
writes a token. If that connection is lost, the service reports `ownership_lost`, stops serving and
exits `3` — it does not continue as a zombie. Bounded in-flight execution is aborted through an
`AbortSignal` passed to the runner.

**Execution guarantee: at-least-once with idempotent persisted results.** A process can die after a
runner answers and before the result commits; that attempt is simply re-run. `recordResult` refuses
a contradictory second answer for the same attempt, so a duplicate run cannot rewrite a stored one.
**Exactly-once physical execution is NOT claimed.**

**Exact runnable commands** (Node 24.20.0, pnpm 10.11.0, private `node_modules` in the worktree):

```
pnpm install --frozen-lockfile
pnpm build
node demo/service/start.mjs --config <prepared-config.json>      # the service

# committed checks
pnpm --filter @cocurrent/server test                              # offline
COCURRENT_TEST_DATABASE_URL=<new empty db> \
  pnpm --filter @cocurrent/server test:integration                # DROPs schema
node demo/service/integration.mjs <private-db-url-file>           # real container path
node demo/service/lifecycle.mjs  <private-db-url-file>            # ownership/crash lifecycle
```

Both `.mjs` probes create a fresh synthetic project per run and require a **newly created,
explicitly verified** database. Never point them at preserved demo or runtime data.

**Startup preflight.** Before readiness is reported the launcher validates, and refuses on failure:
binding/project/epoch/spec-revision coherence; a 40-character `baseCommit` that the baseline
repository actually resolves; every source-manifest entry's bytes; the trusted inventory hashing to
`profile.fixtureDigest` and each trusted file matching; a pinned `sha256:` image digest that
`imageRef` carries; the configured platform matching this host; and a writable capture root. It
also **reads the project row back** and refuses `PROJECT_IDENTITY_MISMATCH` or
`INCOMPATIBLE_HISTORY` rather than relying on `ON CONFLICT DO NOTHING`. No candidate code runs
during preflight and no approval is manufactured.

**Supervised-process contract** (no installer, no login service, nothing global installed):

- Run `pnpm --filter @cocurrent/server migrate` to completion FIRST; the service does apply
  migrations itself on start, but ordering it explicitly keeps schema change out of a restart loop.
- Start in the foreground. Restart on non-zero exit. Do not restart on exit `0` (deliberate SIGTERM).
- Exit `1` = startup refused (bootstrap, ownership, database, bind). Exit `3` = ownership lost.
- Gate restarts on `/healthz`, never `/readyz`: a database outage would restart-loop a healthy
  process.
- Token rotation is **restart-required**. There is no hot rotation; clients read the current file
  on their next call.

## 1. Underlying API entrypoint

`node apps/server/dist/index.js` — built by `pnpm build`, run from a directory whose
`../../specs/` is present (schemas are read at runtime by relative URL from `dist/`).

Environment (never on argv, never logged):

| Variable | Required | Default |
|---|---|---|
| `COCURRENT_DATABASE_URL` | **yes** — absent means permanently not-ready | none |
| `COCURRENT_HOST` | no | `127.0.0.1` |
| `COCURRENT_PORT` | no | `4310` |
| `COCURRENT_MAX_BODY_BYTES` | no | `1048576` |
| `COCURRENT_REQUEST_TIMEOUT_MS` | no | `15000` |
| `COCURRENT_DB_STATEMENT_NAMES` | no | `on` (`off` runs statements unnamed, docs/OPERATIONS.md) |

**Migrations are NOT applied by the entrypoint.** `index.ts` only loads config, creates the pool
and listens. Applying schema is a separate command, `pnpm --filter @cocurrent/server migrate`
(`node dist/migrate-cli.js`), which must run **before** the API is expected to become ready. This
is deliberate — a web process that mutates schema on boot races itself when replicated — but it
means supervision must order the two.

## 2. What this entrypoint actually serves

Measured, not assumed (case 2.8):

| Route | Result |
|---|---|
| `GET /healthz` | 200 always, touches no dependency |
| `GET /readyz` | 200 ready / 503 with a per-check breakdown |
| `POST /v1/snapshots`, `POST /v1/sessions/heartbeat`, `GET /v1/events` | **501 CAPABILITY_MISSING** |
| every `/v1` operation route | **501 CAPABILITY_MISSING** |
| `POST /demo/context`, `GET /demo/status`, `GET /demo/events` | **404 NOT_FOUND** |

**This entrypoint cannot deliver the working route capabilities.** The functioning context, status
and event surface lives in `apps/server/src/demo-server.ts`, which builds a *second, separate*
Fastify instance started only by `demo-cli.ts`. A listening 501 service is not a functioning
product server, and nothing in `index.ts` reaches the demo runtime.

### Smallest wiring patch (proposed, NOT implemented here)

Do **not** simply mount `buildDemoServer`'s routes onto `buildServer`: they carry a different
credential model (a single shared loopback file token) and would silently become the product's auth
if merged. The minimum honest change is instead:

1. Give `buildServer` an optional `demoRuntime` input.
2. When it is present, register the three `/demo/*` handlers on the main instance behind the
   **same** bearer check `demo-server.ts` already implements, and keep the loopback bind assertion.
3. Have `index.ts` construct the runtime only when a demo config is supplied, leaving the default
   deployment exactly as it is today.

That is roughly one new option, one conditional `register`, and no change to `/v1`. It is a
product decision, not a defect fix, so it is proposed rather than applied in this testing
assignment. The alternative — keeping two entrypoints — is also defensible, but then the launcher,
not `index.js`, is the deployment unit and this document must say so.

## 3. Persistent data inventory

Measured (case 4.1). Losing any one of these loses coordination state.

| Store | Location | Backed up by `pg_dump`? |
|---|---|---|
| `projects`, `attempts`, `project_attempt_cursor` | PostgreSQL | yes |
| `runner_jobs` (the dispatched job, JSONB), `pending_dispatches` | PostgreSQL | yes |
| `attempt_results` (raw result + projection, JSONB) | PostgreSQL | yes |
| `session_snapshots` (manifest JSONB + **`blobs_dir` path**) | PostgreSQL | row yes, **bytes no** |
| Captured blob bytes at `blobs_dir/<sha256>` | filesystem | **NO** |
| Demo credential file | filesystem, mode 0600 | must NOT be backed up |

**A database-only backup is insufficient** (case 4.3). `session_snapshots` rows reference an
external directory; the restored database resolves those rows happily while the bytes they name
are absent, so assembly and execution have nothing to read. A restore procedure must capture the
blob directory and the database **together**, and a blob directory captured at a different instant
than the database can reference manifests the database does not have, or vice versa.

Restore was exercised into a second fresh database: all eight tables matched row-for-row and the
source was left untouched.

## 4. Supervision and restart

Evidence: seven crash cases under real `SIGKILL` (section 3 of the report), all recovering.

- `index.ts` handles `SIGINT`/`SIGTERM`, closes the app, ends the pool, exits 0. Safe to restart.
- Prepared work is durable: an attempt, its job and its pending row survive process death, and a
  **new process** picks the pending dispatch up and completes it.
- A process killed between execution and persistence loses the in-flight result entirely — nothing
  half-written — and the attempt stays pending and retryable.
- A late result from that killed run **cannot** overwrite the stored one: it is refused with
  `RESULT_ALREADY_RECORDED`.
- Recommended supervisor: run `migrate` to completion, then start with restart-on-failure and no
  automatic schema mutation.
- **Superseded as of 2026-09-07 for the pilot service.** The statement that there is no in-process
  retry, backoff or job lease was true of `index.js` and is now false of
  `demo/service/start.mjs`, which resumes pending work on startup unattended, retries transient
  failures with bounded backoff, and holds a project-scoped ownership lock. `index.js` on its own
  still has none of that.

## 4b. Restart resumes watching, not only pending work (2026-09-07)

A restart that resumes only *persisted pending work* is not restart recovery. Capture normally
starts through an eligible context activation, so a replacement process that never received one
came up healthy, owned the project, served `/readyz` as `ready` — and silently stopped noticing
saved edits. The lifecycle probe reproduced exactly that: after two service replacements, later
real edits produced no snapshot rows at all.

`demo/service/start.mjs` now also resumes capture at startup for every bound session that already
has at least one admitted snapshot. An admitted snapshot is proof the session was activated
before, so resuming manufactures no approval that did not already exist; a session that was never
activated still waits for a real context activation.

Limitation: edits saved while no service is running are not captured. Capture is a live watcher,
not a scan of the worktree on boot, so the window between processes is lost by design.

## 4c. Fail-closed must be armed at acquisition, not after startup (2026-09-07)

Ownership loss was handled by a listener registered at the END of startup. Startup is a long
window — migrate, bootstrap preflight, HTTP bind, capture resume — and a loss inside it was
emitted to an emitter with no listener: nothing exited, and the process carried on binding,
activating capture and scheduling work **without owning the project**. The lifecycle probe caught
this directly (`svc-c.log`: `state":"ownership_lost"` at `.871`, then `capture_activated` at
`.877`, no exit).

`demo/service/start.mjs` now arms the fail-closed handler on the line after ownership is acquired,
and re-checks `ownership.held()` once startup completes, because an event nobody was listening for
is not evidence of anything. Lifecycle case 10 covers exactly this window.

## 4d. Corrections from coordinator review of REPORT-03 (2026-09-07)

Five acceptance gaps, each reproduced by the coordinator against `f7489f7` before being fixed.

**Storage probing is per-invocation.** The probe file was named from `process.pid` alone, so 20
concurrent probes on a healthy directory produced 1 pass and 19 `EEXIST` failures — a readiness
check reporting a writable directory as unwritable. Worse, `finally` unlinked that path even when
`open(wx)` had failed, so a probe **deleted a pre-existing file it never created**. The name now
carries a per-call UUID and the artifact is removed only when this call demonstrably created it.

**Supersession tracks the dispatched job.** Tracking called `sourcePosition()`, which independently
reads the *latest* source, so a save admitted between preparing and tracking was recorded against
the older attempt and `supersede()` then refused to cancel it. Tracking now uses the participant
positions of the job that was actually persisted (`prepareCurrent` returns them). An admission that
arrives while preparation is still awaiting is recorded and applied the moment the job starts,
rather than dropped because nothing was in flight yet.

**Lifecycle state survives awaits.** Ownership lost inside `prepareCurrent` still produced one
`runCurrent` call and then reported `idle` with problems cleared. Ownership and lifecycle are now
re-checked after every await, and `ownership_lost` / `draining` / `stopped` are terminal: a late
success or a late exception cannot overwrite them with a healthy state. This is a *scheduler*
guarantee; process-level fail-closed remains the real-process exit-3 lifecycle cases.

**Bootstrap validates what the runner actually requires.** Structure is checked before anything
iterates (`bindings: null` threw a `TypeError` ahead of its own named refusal). The image reference
must satisfy the runner's exact `<name>@<digest>` grammar — reading `split('@')[1]` accepted
`node@<pinned digest>@unexpected`. A configured runner now requires `baselineRepository`. Platform
agreement is decided by the runner's own `demoRuntimeViolation` against real `docker info` and
`docker image inspect` metadata; `process.arch` describes this Node process, not the daemon that
will run the candidate.

**Diagnostics carry no raw error text.** `describeError` fell back to `Error.message`, and a
synthetic private marker appeared verbatim in `currentState().problems`. Only an
identifier-shaped `code` or `name` is now accepted, so a message-shaped value cannot pass through.
`SCHEDULER_EXCEPTION`, bounded retry and degraded visibility are unchanged.

Run the probes with:

```
node demo/service/bootstrap.mjs                              # refusal identity, real launcher
node demo/service/lifecycle.mjs <private-db-url-file>        # real processes, signals, Docker
node demo/service/integration.mjs <private-db-url-file>      # six-check service integration
```

## 4a. Service readiness (the pilot service)

`GET /readyz` on the pilot service checks database, migrations, bootstrap identity, worker
ownership, required capabilities and blob storage, and reports how many bound sessions have
admitted source. Three distinct states:

- `ready` — everything above holds and the required capabilities are wired.
- `setup_required` — correctly configured and owning the project, but a required capability
  (`runDemoCandidate`, `startDemoCapture`) is absent. **Not ready for this workflow.** A missing
  projection is optional and does not block; status is served with `projection: null`.
- `not_ready` — database, migrations, bootstrap, ownership or blob storage failed.

`/healthz` means the process is alive and touches no dependency. Both are unauthenticated on
purpose: a supervisor must be able to restart a process whose credential it cannot read, and
neither response carries project data or secrets. The `/demo/*` routes remain token-gated.

## 5. Readiness probe (underlying API)

`GET /readyz` — 200 only when config, database and migrations all pass; 503 otherwise, with a
per-check breakdown. Verified against: unmigrated database, missing URL, unreachable/wrong URL,
schema behind disk, and a drifted (edited) applied migration. `GET /healthz` stays 200 throughout,
so liveness and readiness are genuinely distinct.

Use `/healthz` for restart decisions and `/readyz` for traffic admission. Never gate restarts on
`/readyz`: a database outage would restart-loop a healthy process.

## 6. Failure visibility

- Readiness details are deliberately coarse. An unreachable database reports `error code 28P01`
  with **no** host, user, password or database name (verified).
- Config problems name the variable and why, never the value.
- `index.ts` logs config problems at warn on boot via Fastify's logger.
- **Gap:** there is no metric, structured event or alert surface. A stranded pending dispatch is
  invisible unless something queries `pending_dispatches`. Retention and GC do not exist (case
  4.4): `attempts`, `attempt_results` and `session_snapshots` grow without bound, as does the blob
  directory, and `manifest`/`result` JSONB columns have no size cap.

## 5b. Readiness is gated on every required fact

`/readyz` returns `ready` only when database, migrations, bootstrap validation, worker ownership,
**writable** storage, the **enumerated** required capabilities and a healthy scheduler all hold.

- Required capability keys are enumerated, so a key the launcher never reported counts as
  **missing** rather than silently wired.
- Storage is proven by writing and removing a probe file. Directory existence is not writability.
- A `degraded`, `draining`, `stopped` or `ownership_lost` scheduler is **not ready**.
- The capabilities detail names only what was actually checked; it does not claim "all
  capabilities" when only the required ones were verified.

Readiness never alters `canStart` or the context hashes. Per R13 a project may hold usable approved
context while verification is `setup_required`; hiding a readiness gap by changing context would be
the wrong layer.

## 6a. Restore portability gap

A restore needs a **consistent DB + blob set**: `session_snapshots.blobs_dir` stores an absolute
path recorded at capture time. Restoring the database onto a machine where that path does not exist,
or into a differently-rooted checkout, leaves rows whose bytes cannot be resolved even though the
database restores cleanly. Nothing rewrites those paths today. Treat the pair as one backup unit and
restore to the same absolute layout, or accept that assembly for historical attempts will fail.

Destructive GC and retention deletion are deliberately **not implemented** in this slice. File and
row growth remains a stated gate for longer pilots.

## 7. What this plan does not claim

One `docker-compose` PostgreSQL is **not** the product stack — it is a database for local
validation. No Docker socket is mounted into any API process, no unauthenticated network route is
opened, and no per-user auth exists to fabricate: the demo credential is a single shared loopback
file token, which is a trusted-bootstrap shortcut and not authentication.
