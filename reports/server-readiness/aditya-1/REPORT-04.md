# Server readiness 04 — closing the REPORT-03 acceptance gaps

**Continued from** `1376bd41a258ab11ac60c703f37ab969e5711389` ·
**reviewed implementation** `f7489f7ab270b7b27071504acef13046c289cdbe` ·
**branch** `codex/aditya-1-server-check-20260907`
**corrections (implementation + tests)** `ef651e0212e63e973317ea4932454996f2c672c6`
No push. REPORT.md, REPORT-02 and REPORT-03 and every prior commit are preserved.

All five findings were real. Each was reproduced before being changed, and each correction is
pinned by a regression that **fails on `f7489f7`**. Still a bounded pilot candidate, not
production-ready.

## 1. Storage probes are safe under concurrency and own only what they created

The probe path contained only `process.pid`. Two consequences, both confirmed:

- twenty concurrent probes on a writable directory gave **1 pass, 19 `not writable: EEXIST`** — a
  readiness check calling a healthy directory unwritable;
- `finally` unlinked that path **even when `open("wx")` had failed**, so a probe deleted a
  pre-existing file it had never created.

The path now carries a per-invocation `randomUUID()`, and the artifact is unlinked only when a
`created` flag proves this call made it. A failed probe removes nothing.

Regressions (`apps/server/test/storage-probe.test.ts`, real temporary directories, no mocking):
twenty concurrent probes all succeed and clean up; a file planted at exactly the old pid-derived
path survives with its bytes intact; a `0o500` directory still reports `not writable` and leaves
nothing behind; an absent directory is still distinguished; twelve concurrent `serviceReadiness`
calls all report ready with `source_blob_storage` true.

## 2. Supersession tracks the job that was actually dispatched

`prepareCurrent` persists a job, but the scheduler then called `sourcePosition()`, which
independently selects the **latest** source. Reproduced: a job dispatched at `session.a` sequence 1
was recorded as running sequence 2, so `supersede("session.a", 2)` returned `false` and left the
job signal live.

`prepareCurrent` now returns `position`, derived from the participant sequences of the job it
persisted (`jobSourcePosition(prepared.dispatch.job)`), and the scheduler tracks that. The latest
source is never substituted under an older attempt identity.

The await boundary is covered too. A save admitted while preparation is still running has no
in-flight job to compare against; that admission is now **recorded** and applied the moment the job
starts, so an already-superseded job begins with an aborted signal instead of running to completion
unaware. Selective cancellation is intact — an admission for a session the job does not cover, or
at a sequence the job already runs, still cancels nothing — and an aborted controller is still
never handed to the next job.

This showed up in real behaviour: lifecycle case 1 now stores
`["cancelled","cancelled","passed"]` where it previously stored `["cancelled","passed"]`. The extra
cancellation is a supersession that used to be silently lost.

## 3. Ownership and lifecycle state survive awaits

Reproduced: ownership lost inside `prepareCurrent` still produced **one `runCurrent` call**, and
the cycle finished reporting `idle` with `problems: []` — a healthy-looking scheduler that no
longer owned the project.

`lifecycleEnded()` is now consulted after every await — after preparation, after execution, after
each backoff sleep, and at the top of each attempt — and `ownership_lost`, `draining` and `stopped`
are terminal states that a late success or a late exception cannot overwrite. The `request()`
catch and the cycle's exception handler both refuse to report `degraded` over a terminal state.

**Scope, stated precisely:** this is a *scheduler* guarantee. It does not replace and does not
weaken the process-level fail-closed evidence — lifecycle cases 6 and 10 remain real processes
exiting 3 on ownership loss, including loss during startup. The coordinator's successful real
launcher exit-3 test stands; the defect was that the scheduler seam alone did not hold the same
line.

## 4. Bootstrap validation finished

| Input | Before | Now |
|---|---|---|
| `node@<pinned digest>@unexpected` | accepted (`split('@')[1]` ignored the extra segment) | `BOOTSTRAP_INVALID`: must be exactly `<name>@<digest>` |
| missing `baselineRepository` | baseline resolution silently skipped | `BOOTSTRAP_INVALID` when a runner is configured |
| profile `linux/arm64` vs config `linux/amd64` | accepted | `BOOTSTRAP_INVALID` naming both |
| `bindings: null` | `TypeError` before its own validation | `BINDINGS_INVALID` |

Structure is validated before anything iterates or reads nested properties — bindings, graph,
source manifest, profile, approval and trusted inventory. The image grammar is the runner's own
(`imageRef.split('@').length !== 2` is exactly the rule at `demo-runner.ts:527`). Platform
agreement is decided by importing the **configured** runner module and calling its
`demoRuntimeViolation(approvedPlatform, dockerDaemonMetadata, dockerImageMetadata)`, with the two
strings read from real `docker info` and `docker image inspect`. `process.arch` describes this Node
process, not the daemon that will run the candidate, so it is no longer used. If that metadata
cannot be read at all, bootstrap refuses rather than assuming: unverified is not verified.

No approved production hash was altered and no runner check was weakened — the launcher now
enforces the runner's rules instead of a weaker private copy. The probe's approval fixture is
explicitly labelled (`approvedBy: "SYNTHETIC-BOOTSTRAP-FIXTURE-ONLY"`, `testFixtureOnly: true`) and
approves only the graph and profile `demo/prepare.mjs` just produced.

`demo/service/bootstrap.mjs` asserts **which** refusal each case earns. Its control case is a valid
configuration reaching the later `DATABASE_CONFIG_NOT_PRIVATE` check — that proves bootstrap
accepted it and, as the review says, never means the service was READY.

## 5. Scheduler diagnostics are credential-safe

`describeError` fell back to `Error.message.slice(0, 160)`, and a synthetic private marker appeared
unchanged in `currentState().problems`. Only an **identifier-shaped** value is accepted now
(`/^[A-Za-z0-9_.-]{1,40}$/` on `code`, then `name`); anything containing spaces, punctuation or a
URL cannot pass through, and an unrecognised error becomes `unidentified error`. A numeric `code`
is rendered as a number.

Diagnosability is retained where it is safe: a `pg`/Node error still reports `ECONNREFUSED`,
`57P01`, `EEXIST`. `SCHEDULER_EXCEPTION`, bounded retry/backoff and the visible `degraded` state
are unchanged. Tests assert marker absence in both the returned state and the emitted events. No
real credential appears in any fixture, log or report; the marker is a literal string.

## Regression validity — the new tests fail on `f7489f7`

Run in a detached worktree at `f7489f7` with the new test files copied in:

| Suite | On `f7489f7` | On `ef651e0` |
|---|---|---|
| `storage-probe.test.ts` + `scheduler-identity.test.ts` | **10 failed**, 4 passed | 14 passed |
| `demo/service/bootstrap.mjs` | **5 failed**, 1 passed | 6 passed |

The four unit cases and one bootstrap case that pass on both are controls and
already-correct behaviours (absent directory, honest write failure, an admission that merely
completes the set, a preserved `ECONNREFUSED`, and the valid-config control). They guard against
regression in the other direction; they do not distinguish the two commits, and are not counted as
evidence that anything was fixed.

## Commands and exits (Node 24.20.0)

| Command | Exit | Result |
|---|---|---|
| `pnpm --filter @cocurrent/server build` | 0 | |
| `pnpm --filter @cocurrent/server typecheck` | 0 | |
| `oxlint --deny-warnings apps/server demo/service` | 0 | |
| `prettier --check apps/server/src/**/*.ts apps/server/test/**/*.ts` | 0 | |
| `pnpm --filter @cocurrent/server test` | 0 | **145 passed**, 9 files (was 131) |
| `pnpm --filter @cocurrent/server test:integration` | 0 | 129 passed, 5 files, db `cc_sr_a1_vitest04_1788766839` |
| `node demo/service/bootstrap.mjs` | 0 | **6 pass, 0 fail** |
| `node demo/service/integration.mjs <db-url-file>` | 0 | 6 checks, db `cc_sr_a1_integ04_1788766839` |
| `node demo/service/lifecycle.mjs <db-url-file>` | 0 | **10 pass, 0 fail**, db `cc_sr_a1_life04_1788766839` |
| `git diff --check` | 0 | |

All three databases were created new for this correction round on my own container
`cc-sr-a1-postgres` (127.0.0.1:15441) and are explicitly identified above. No existing, runtime or
peer database was targeted. Connection strings live only in mode-0600 ignored files.

Lifecycle evidence: `.cocurrent-local/service-lifecycle-pycJJV`. Bootstrap evidence:
`.cocurrent-local/service-bootstrap-lGnfE1`. Integration evidence:
`.cocurrent-local/service-integration-eMAd6r`.

## Preserved semantics

Context hashes and the `canStart` / R13 policy are untouched. The execution guarantee remains
**at-least-once with idempotent persisted results**; exactly-once physical execution after a crash
is not claimed, and lifecycle case 8 (`RESULT_ALREADY_RECORDED`) is what keeps that honest.

## Blockers

| Id | Severity | Item |
|---|---|---|
| B1 | high | **Integrated mid-assembly supersession remains `not_run`.** Corrected source note: Aditya 2 now has `beb4cdc` / `7fae265`, but that candidate is **held for additional fixes**. No integration with a held candidate is claimed or attempted. My side is proven in isolation only — the scheduler aborts the correct attempt; what stays unproven is an abort taking effect *inside* preparation. |
| B2 | medium | Edits saved while no service is running are never captured; capture is a live watcher, not a boot-time scan. |
| B3 | medium | Windows/WSL2 and AMD64 execution remain unexecuted. Local macOS/arm64 only. |
| B4 | medium | No retention or GC. |
| B5 | medium | Restore portability: `session_snapshots.blobs_dir` is absolute, so a database-only restore leaves unresolvable rows. |
| B6 | low | The advisory lock is scoped to one PostgreSQL instance. |
| B7 | medium | One exited candidate container from an earlier aborted run of mine survives; left in place as evidence. No reaper was added — sweeping by name prefix could hit another agent's containers, and the prefix alone does not establish ownership. |

Bootstrap now refuses when Docker daemon or image metadata cannot be read. That is deliberate — an
unverifiable platform is not a verified one — but it does mean a service will not start while
Docker is down, rather than starting and reporting `setup_required`.

## Resource ownership

Mine, still running: container `cc-sr-a1-postgres` and the databases named above, all created by
me. Mine, stopped: every probe service and lifecycle child process from this round. Untouched:
every other container, database, worktree, branch and report on this machine, including the
coordinator's `cc-c1-server-main-pg` and its retained review evidence.

## Not done

No UI. No push, no merge, no write to main. No reaper, no peer-container cleanup. Stopping for
review.
