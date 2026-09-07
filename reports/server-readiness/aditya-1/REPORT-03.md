# Server readiness 03 — truthful readiness, validated bootstrap, and real restart recovery

**Baseline** `0bf930eff28dd359f29746a47ee58bf609664265` ·
**branch** `codex/aditya-1-server-check-20260907` ·
**implementation + tests** `f7489f7ab270b7b27071504acef13046c289cdbe`
Worktree `.cocurrent-local/server-check-aditya-1`, verified on arrival to be on that branch at
exactly `0bf930e` with a clean tree. Nothing was reset or overwritten. REPORT.md and REPORT-02.md
are preserved unchanged. **No push.**

Still a bounded pilot candidate. **Not production-ready.**

## What this checkpoint changes

| Item | Where |
|---|---|
| 1 Truthful readiness | `apps/server/src/service.ts` |
| 2 Bootstrap preflight before readiness | `demo/service/start.mjs` |
| 3 Scheduler exception handling | `apps/server/src/service.ts` |
| 4 Per-attempt supersession cancellation | `apps/server/src/service.ts`, `demo/service/start.mjs` |
| 5 Reproducible lifecycle tests | `demo/service/lifecycle.mjs`, `apps/server/test/service-readiness.test.ts` |
| Deployment plan | `infra/server-readiness.md` §4b, §4c |

Ownership (`apps/server/src/ownership.ts`) changed only to make owner identification correct:
`application_name` is truncated by PostgreSQL at 63 bytes, so a long project id produced a
truncated name and every name-based owner lookup silently missed. The name now carries the short
lock key and all lookups match on `pg_locks`.

Untouched, as assigned: doctor, preparation tooling, adapters, runner, companion, shared schemas,
root dependencies, `/v1` stubs, `demo/launch.mjs`.

## 1. Readiness is truthful

- Required capabilities are **enumerated** (`runDemoCandidate`, `startDemoCapture`). A key that is
  absent from the capability map is **missing**, not assumed present. The detail line says
  `required capabilities verified: …` — never "all capabilities", which was an over-claim when only
  the required ones were checked.
- `projectDemoStatus` is optional: status is still served, with `projection: null`.
- Scheduler state is a hard gate. `degraded`, `draining`, `stopped` and `ownership_lost` cannot
  report ready. `idle`, `scheduling`, `retrying` and `starting` can.
- Storage is proven by **writing**: `storageProbe()` opens a probe file with `wx`, writes, closes
  and unlinks it, and distinguishes "directory is absent" from "not writable: EACCES". Directory
  existence is not accepted as evidence.
- A usable approved context is preserved while verification is `setup_required`. `canStart` and the
  shared context hash are unchanged (R13). The server already returned
  `canStart:true, blocked:false, verificationState:setup_required`; nothing here hides a readiness
  problem to make that true, and native visibility is Aditya 3's.

## 2. Bootstrap inputs are validated before readiness

`demo/service/start.mjs` collects every failure and refuses with `BOOTSTRAP_INVALID` rather than
starting and hoping:

- binding ⇄ project / epoch / baseline / spec-revision coherence, and a usable `intentRevision`;
- `baseCommit` is 40 hex **and** resolves in the configured baseline repository
  (`git rev-parse --verify <commit>^{commit}` — reads refs, runs no project code);
- every source-manifest entry re-hashed against its recorded `sha256`;
- the trusted inventory hashed to `profile.fixtureDigest`, and **each** trusted file re-hashed;
- the pinned `sha256:` image digest carried by `imageRef`, and the pinned platform;
- storage usable by the write probe above.

The project row is **read back** after the `ON CONFLICT DO NOTHING` insert. A pre-existing row with
a different identity is refused (`PROJECT_IDENTITY_MISMATCH` / `INCOMPATIBLE_HISTORY`), rather than
silently accepted because the insert was a no-op. No candidate code is executed during preflight
and no project approval is manufactured.

## 3. Scheduler exceptions are no longer discarded

`request()` previously caught and dropped drain exceptions, so a thrown database or runtime error
disappeared. It now records `SCHEDULER_EXCEPTION`, enters bounded retry with backoff, and after the
bound stays in a visible `degraded` state instead of looping silently. A setup gap is treated as a
**state**, not a transient error. Polling unchanged source allocates no new attempt.

## 4. Supersession cancels one attempt, not the scheduler

`supersede(sessionId, sequence)` compares the admitted sequence against the sequences the in-flight
job actually started from, and aborts only that job's controller. An earlier version fired on every
admission and cancelled the very work a save had just triggered. Ownership loss and shutdown still
abort through the lifecycle controller. An **aborted** controller is never reused for the next job;
reusing a controller that was never aborted is fine and is what the code does. The runner
`AbortSignal` interface is unchanged — `signal` is read at call time so each job gets its own.

## 5. Restart recovery: two defects the lifecycle tests found

**Watching did not resume.** Capture starts through an eligible context activation. A replacement
process therefore came up healthy, owned the project, reported `/readyz` `ready` — and silently
stopped noticing saved edits. The probe reproduced it exactly: after two replacements, later real
edits produced no snapshot rows at all. Capture is now resumed at startup for every bound session
that already has an admitted snapshot; an admitted snapshot is proof the session was activated
before, so this manufactures no approval. A session never activated still waits for a real
activation. Edits saved while no service is running are still lost — capture is a live watcher, not
a boot-time scan.

**Fail-closed was armed too late.** The ownership-loss listener was registered at the *end* of
startup. Startup is long (migrate, preflight, bind, capture resume), and a loss inside that window
was emitted to an emitter with no listener: nothing exited. `svc-c.log` from that run shows
`state":"ownership_lost"` at `.871` followed by `capture_activated` at `.877` and no exit — a
zombie serving without ownership. The handler is now armed the line after ownership is acquired,
and `ownership.held()` is re-checked when startup completes, because an event nobody was listening
for is not evidence. The handler also no longer calls `pool.end()`: doing so under in-flight
startup queries threw `Cannot use a pool after calling end`, turning the fail-closed exit 3 into a
crash exit 1. Lifecycle case 10 covers this window and was written from the failure.

Both were found by the tests, not by reading the code, and both were fixed before this report.

## Gates (all on Node 24.20.0; the shell had drifted to v26 and was pinned back)

| Command | Exit | Result |
|---|---|---|
| `pnpm --filter @cocurrent/server build` | 0 | |
| `pnpm --filter @cocurrent/server typecheck` | 0 | |
| `oxlint --deny-warnings apps/server demo/service` | 0 | verified live with a canary file that it does detect violations |
| `prettier --check apps/server/src/**/*.ts apps/server/test/**/*.ts` | 0 | |
| `pnpm --filter @cocurrent/server test` | 0 | 131 passed, 7 files |
| `pnpm --filter @cocurrent/server test:integration` | 0 | 129 passed, 5 files, fresh db `cc_sr_a1_vitest_03_1788765034` |
| `node demo/service/integration.mjs <db-url-file>` | 0 | 6 checks, fresh db `cc_sr_a1_integ_03_1788765015` |
| `node demo/service/lifecycle.mjs <db-url-file>` | 0 | **10 pass, 0 fail**, fresh db `cc_sr_a1_lifecycle_1788765054` |
| `git diff --check` | 0 | |

Every database used by a suite that drops or recreates schema was **created new for this
assignment** on my own container `cc-sr-a1-postgres` (127.0.0.1:15441). No discovered existing
database, no runtime or demo data, was targeted. Connection strings live only in mode-0600 ignored
files and appear in no output, log or report.

## Lifecycle cases (final run, evidence `.cocurrent-local/service-lifecycle-VHyzGI`)

| # | Case | Observed |
|---|---|---|
| 1 | genuine constrained runner produces a real container outcome | `stored=["cancelled","passed"]; terminal=1` |
| 2 | readiness reports every required fact | `200 ready` with all eight checks true |
| 3 | a second service for the same project refuses | `PROJECT_ALREADY_OWNED`, exit 1, never binds |
| 4 | replacement takes over after SIGKILL, unattended | `signal=SIGKILL; replacement listening=true` |
| 5 | owned candidate containers after abrupt death | no owned container survived; none of another run touched |
| 6 | losing the ownership session stops the service | `lost=true; exit=3; healthz=0` |
| 7 | SIGTERM during real work drains and releases ownership | `captureResumed=true; workStartedAfterEdit=true; exit=0; reacquired=true` |
| 8 | a contradictory duplicate result is refused | `RESULT_ALREADY_RECORDED; stored=["passed"]` |
| 9 | newer saved source supersedes rather than overwriting | attempt moved `att.2a556214…` → `att.88b2381c…` |
| 10 | ownership lost **during startup** still fails closed | `exit=3; declared=true` |

Case 1 satisfies the requirement that at least one recovery finishes through the genuine
constrained Docker runner: a real saved edit is captured, dispatched, executed in the pinned image
and reaches a terminal `passed`. The `cancelled` row beside it is the superseded earlier attempt —
supersession working, not a failure.

**Container inspection after a crash (case 5).** After `SIGKILL` of the owning service, containers
named `cc-demo-<attemptId>-*` are enumerated with `docker ps -a` and reported either way. None
survived: the runner removes its own container. Nothing outside that exact prefix was inspected or
touched, and the probe prints any survivor rather than cleaning it up.

One orphan does exist, and it is mine: `cc-demo-att.2621943223b27841554d47bf0732126e-mtqvw8sk`,
`Exited (0)`, traced to database `cc_sr_a1_lifecycle_1788763988` from an earlier run whose service
I killed **externally**, outside the probe's own flow. So the honest finding is narrower than case
5 alone suggests: the runner removes its container on the paths the probe exercises, but a service
killed at the wrong moment can leave an exited container behind. Nothing reaps it today. I left it
in place as evidence rather than deleting it, and no orphan reaper was added — reaping by name
prefix is exactly the kind of destructive sweep that could hit another agent's containers, and the
prefix alone does not prove which run owns one. Attributing it required querying my databases.

Every service's stdout is now persisted to `<evidence>/svc-*.log`. It was in-memory only, which is
why the first case-9 failure took a database autopsy to explain.

## Evidence: real versus seam

**Real** — HTTP on loopback; PostgreSQL including advisory locks, `pg_terminate_backend` and
`pg_stat_activity`; real child processes under real `SIGKILL`/`SIGTERM`; Git; the genuine
`apps/runner/src/demo-runner.ts` executing candidates in the pinned image with a real trusted tree
and fixture digest.

**Seam** — the 25 tests in `service-readiness.test.ts` are offline and use labelled control-flow
doubles for the runner and capture. They assert readiness logic and scheduler behaviour only, and
are marked as such.

**Not run** — see blockers.

## Corrections made during this checkpoint

- Case 9 was first reported as a supersession failure. It was not: capture had never resumed after
  restart. Diagnosed from the database (only two attempts, both from the first service), then
  fixed in the launcher rather than by weakening the assertion.
- Case 7 could previously be satisfied by startup-resume scheduling rather than by the edit under
  test. It now requires capture to have resumed and the work to start *after* a recorded mark.
- My own restart-resume change widened the latent fail-closed race into a reproducible zombie.
  Reported here rather than quietly repaired.
- `pgrep -f "…lifecycle.mjs"` in a waiting shell matches that shell's own command line, so three
  waiters never terminated and a finished run looked stuck. Cost time, no wrong claim published.

## Blockers and limitations

| Id | Severity | Item |
|---|---|---|
| B1 | high | **Integrated mid-assembly supersession is `not_run`.** It depends on Aditya 2's correction making the preparation pipeline responsive to the AbortSignal. `codex/aditya-2-server-check-20260907` is at `0bf930e` — my exact baseline — so no such correction exists to test against. My side is proven in isolation (unit tests for `supersede` selectivity, lifecycle case 9); what is unproven is an abort taking effect *mid-preparation*. |
| B2 | medium | Edits saved while no service is running are never captured. Capture is a live watcher; the between-processes window is lost by design. |
| B3 | medium | Windows/WSL2 portability unexecuted. Local macOS only. |
| B4 | medium | No retention or GC. Unchanged by decision; growth is a stated gate for longer pilots. |
| B5 | medium | Restore portability: `session_snapshots.blobs_dir` stores an absolute path, so a database-only restore leaves rows whose bytes cannot be resolved. |
| B6 | low | The advisory lock is scoped to one PostgreSQL instance. Two services pointed at different databases for the same project id would both believe they own it. |

Limitations unchanged from REPORT-02: one project, one operator, loopback only; a single shared
local token, not per-user auth; the scheduler is one serialised loop, not a queue framework;
`index.js` alone is still a 501-only service — the pilot service is the deployment unit.

The execution guarantee is **at-least-once with idempotent persisted results**. Exactly-once
physical execution after a crash is not claimed and case 8 is what keeps that honest.

## Not done

No push. No UI. No production-ready claim. Stopping at this server checkpoint.
