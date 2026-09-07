# Server readiness 02 — operational local service and automatic restart recovery

**Start** `7518bae1a591b0531dba5d0daebe858c31e17e76` ·
**branch** `codex/aditya-1-server-check-20260907` ·
**tested implementation** `a49b5496cb5146cf4e6e02e56f960608ef7cec52`
Worktree `.cocurrent-local/server-check-aditya-1`, verified clean at `7518bae` on arrival. No push.
REPORT.md and all prior commits preserved.

A bounded operational service **candidate**. Not production-ready. Three-party onboarding and
arbitrary repository profiles remain separate gates.

## What changed since REPORT.md

REPORT.md's recovery evidence was recovery **after an explicit call** — the test invoked
`runCurrent`. That is now superseded: the service resumes persisted pending work **by itself** at
startup, proven by a probe that never calls `runCurrent` (case 6.2, 6.5).

| Deliverable | Where |
|---|---|
| Ownership lock (cross-process) | `apps/server/src/ownership.ts` |
| Scheduler, retry/backoff, readiness | `apps/server/src/service.ts` |
| Narrow optional probe seam | `apps/server/src/demo-server.ts` |
| Local pilot service launcher | `demo/service/start.mjs` + `AGENTS.md` |
| Deployment plan | `infra/server-readiness.md` §0, §4a, §6a |

`/v1` stubs are unchanged. The demo token was **not** grafted into a public product API.
`demo/launch.mjs`, `prepare*.mjs`, `connected-mac-test.mjs`, adapters, runner, companion, context,
analysis, schemas and root manifests are untouched.

## Decisions as implemented

**Deployment unit** — `node demo/service/start.mjs --config <prepared-config.json>`. One operator,
one prepared project, loopback literal `127.0.0.1`. No LAN, no multi-tenant claim, no installer,
no login service.

**One service per project** — a project-scoped PostgreSQL **session advisory lock** on a dedicated
connection, not the in-process JS chain, which says nothing about a second process. Chosen because
the database releases a session lock however the session ends: no renewal timer, no fencing tokens,
no lock table to garbage-collect. A second instance refuses **before** binding a port or writing a
token.

**Fail closed** — losing the ownership connection stops scheduling, aborts bounded execution via an
`AbortSignal` handed to the runner, closes the listener and exits `3`.

**Honest guarantee** — **at-least-once execution with idempotent persisted results.** A process can
die after a runner answers and before the result commits; that attempt is simply re-run, and
`recordResult` refuses a contradictory second answer. **Exactly-once physical execution after a
crash is not claimed.**

## Evidence — 11/11, real processes and database

`.cocurrent-local/server-readiness/probe-service.mjs`. Every service instance is a real child
process; every kill is a real signal to a PID this probe spawned.

| # | Case | Observed |
|---|---|---|
| 6.1 | launcher starts | binds `127.0.0.1:4412`, logs the token **file path**, never its contents |
| 6.2 | **unattended resume** | seeded pending attempt executed with **no external call**; stored result matches the seeded attempt id |
| 6.3 | same-service probes | `healthz 200 alive` unauthenticated · `readyz 200 ready` with 8 named checks · `/demo/status` 200 authed, **401 unauthed** |
| 6.4 | second instance | `PROJECT_ALREADY_OWNED`, names holder `pid 69 (cocurrent-owner-proj.svc)`, exit 1, never bound |
| 6.5 | **SIGKILL the owner** | replacement acquires ownership, listens, and executes the pending attempt unattended; 2 stored results |
| 6.6 | **ownership connection killed** | `pg_terminate_backend` → `ownership_lost`, exit **3**, `/healthz` unreachable — no zombie |
| 6.7 | SIGTERM during work | exit 0, `shutdown_complete`, `scheduler.stopped`, ownership **immediately reacquirable** |
| 6.8 | port in use | fails visibly, and ownership is free afterwards |
| 6.9 | database unavailable | exit 1, `OWNERSHIP_DATABASE_UNAVAILABLE: 3D000`, **no connection string leaked** |
| 6.10 | required capability absent | `healthz 200`, `readyz 503 setup_required`, names `missing: runDemoCandidate, projectDemoStatus, startDemoCapture`; **no result invented** |
| 6.11 | stale source while pending | newer source admitted without preparing → status flips `stale=false` → `stale=true`; superseded result not presented as current |

**Real vs seam.** Real: every HTTP call, every PostgreSQL operation, every process spawn/signal,
the advisory lock, `pg_terminate_backend`, the bind collision — and, separately, the **real**
`apps/runner/src/demo-runner.ts` loaded and executed through the launcher (blocker 1 below).
**Seam:** in cases 6.1–6.11 `runDemoCandidate` and `startDemoCapture` are labelled test doubles in
their own modules, loaded exactly as real ones would be. They exercise control flow and are **not
execution evidence**.

### Retained from milestone 1, re-run green

`pnpm --filter @cocurrent/server test` 106 · `test:integration` **129** on a **fresh** database
(`cc_sr_a1_integ_02`, because the suite leaves a synthetic `0005` behind — REPORT.md finding F4).
Startup 8/8 and recovery 7/7 probes unchanged and still passing. `build`, `typecheck`,
`oxlint apps/server demo/service`, `prettier --check apps/server/**/*.ts`, `git diff --check` all 0.

Re-run even though the changed path is largely additive, per the instruction to re-run suites
covering changed behavior regardless of whether the path itself does I/O — the same rule whose
earlier violation caused REPORT.md's two baseline failures.

## Design choice worth flagging

Readiness initially treated **every** capability as required, so a service with a runner but no
projection reported `setup_required`. That was wrong. Now `runDemoCandidate` and `startDemoCapture`
are **required** (this workflow cannot verify saved source without them) and `projectDemoStatus` is
**optional** (status is still served, with `projection: null`). Found by my own probe expectation
disagreeing with the implementation; I fixed the implementation, not the expectation.

## Named blockers — not synthesized

1. **The real runner IS wired and was exercised; a real containerised PASS was not.** I first wrote
   that the runner could not be loaded because `apps/runner/src/demo-runner.ts` is TypeScript with
   no `dist/`. **That was wrong** — Node 24 imports it natively, and I verified it before publishing
   the claim. Corrected evidence: pointing the launcher at the real
   `apps/runner/src/demo-runner.ts` starts cleanly, reports `runDemoCandidate: true`, resumes the
   pending attempt unattended, and the real runner **refuses honestly**:

   ```
   scheduler.executed  status=setup_required
   setupReason: imageRef node@sha256:eeee… does not carry the job's pinned image digest
   ```

   Stored as `setup_required`, never as a pass. That is the real constrained runner path running
   under the supervised launcher and correctly declining a fixture whose image identity is fake.
   What remains unproven is a real containerised **pass**, which needs a genuine per-platform image
   digest plus a trusted tree matching `profile.fixtureDigest` — C2's prepared demo runtime has
   those; my synthetic fixture deliberately does not, and I did not point this service at the
   preserved demo runtime data. **This is the one gate to close for a full end-to-end claim.**
2. **Windows/WSL2 portability** — unexecuted, separate gate.
3. **Retention/GC** — still absent by decision; no destructive GC implemented. Growth remains a
   stated gate for longer pilots.
4. **Restore portability** — `blobs_dir` stores an absolute path; restoring to a different layout
   leaves rows whose bytes cannot be resolved. Recorded in `infra/server-readiness.md` §6a.

## Limitations

- One project, one operator, loopback only. No LAN, no auth beyond a single shared local token.
- Token rotation is restart-required by decision; no hot rotation.
- The scheduler is one serialized loop, not a queue framework. Correct for a single owner; a second
  owner is prevented rather than coordinated.
- `index.js` alone remains a 501-only service. The pilot service, not `index.js`, is the deployment
  unit — `infra/server-readiness.md` §0 now says so, and the previously proposed wiring patch stays
  proposed and unapplied.

## Reproduce

```
docker start cc-sr-a1-postgres
export PATH=/Users/adityarohilla/.nvm/versions/node/v24.20.0/bin:/opt/homebrew/bin:/usr/local/bin:$PATH
pnpm install --frozen-lockfile && pnpm build
node .cocurrent-local/server-readiness/probe-service.mjs        # 11 cases
node .cocurrent-local/server-readiness/probe-startup.mjs        # 8 cases
node .cocurrent-local/server-readiness/probe-recovery.mjs       # 7 cases
COCURRENT_TEST_DATABASE_URL=<fresh db> pnpm --filter @cocurrent/server test:integration
```

Probes create only `cc_sr_a1_*` databases and read the database URL from a mode-0600 git-ignored
file. Ports 4412/4413 were checked free before binding. No Docker setting changed, no other
container touched, no existing demo resource altered.
