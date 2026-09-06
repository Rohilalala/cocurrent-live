# Server readiness — aditya-1

**Baseline** `b9fbde491f8927f135334353295c22719073d98d` ·
**branch** `codex/aditya-1-server-check-20260907` ·
**tested commit** `54479dee4a12b8a490180196f1616305a32532fd`
Worktree `/Users/adityarohilla/Documents/cocurrent live/.cocurrent-local/server-check-aditya-1`,
clean at the exact baseline on arrival. No push (none authorized). My earlier implementation
worktree was recorded and left untouched: `agent/aditya/w0` at `0f55b3865c5642f92f444f3804869dafd9f3a899`, clean.

This tests an explicitly labeled **integration candidate**. A suite pass is component evidence,
not server acceptance.

## Verdict

**Startup and crash recovery: PASS.** Fifteen real-database cases, including seven under genuine
`SIGKILL` of recorded child PIDs. Nothing was half-written, nothing was falsely marked passing, and
a restarted process completes work its predecessor prepared.

**Deployment readiness: NOT READY, for one structural reason.** `node dist/index.js` cannot serve
the product's working capability. It answers `501 CAPABILITY_MISSING` on every `/v1` route and
**404** on `/demo/*`; the functioning context/status/event surface is a *separate* Fastify instance
in `demo-server.ts` that only `demo-cli.ts` starts. A listening 501 service is not a functioning
product server. This is a wiring gap, not a defect, and it is the single thing standing between
this and a deployable local server.

**Repository-scale limits: unproven and structurally bounded.** No retention, no GC, no size caps,
no in-process retry or job lease. Details below.

## Resources actually used

| | |
|---|---|
| Container | `cc-sr-a1-postgres`, postgres:17.6-alpine, `--memory=512m`, `127.0.0.1:15441` |
| Databases (all new, `cc_sr_a1_*`) | `_base`, `_integ_01`, `_start_01..04`, `_recovery`, `_restore` |
| API port | 4411 (verified free before binding) |
| Toolchain | Node 24.20.0, pnpm 10.11.0, Docker 29.5.2 |
| Secrets | mode-0600 files under `.cocurrent-local/server-readiness/` (git-ignored); never on argv or in output |

Docker had 5.79 GiB with ~570 MiB already in use across eight pre-existing containers. I added one
512 MiB container, changed no Docker setting, and stopped/removed nothing of anyone else's.

**Target identity was verified before any destructive suite**: `current_database=cc_sr_a1_integ_01`,
0 tables, created by me. No discovered or demo database was ever used.

## 1. Gates

| Command | Exit | Duration | Result |
|---|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | 0.7 s | local `node_modules`, no root file edited |
| `pnpm build` | 0 | 3.3 s | |
| `pnpm --filter @cocurrent/server test` | 0 | ~1 s | 106 passed, 6 files |
| `pnpm --filter @cocurrent/server test:integration` | **1 → 0** | ~3 s | **2 failed at baseline**, 129 passed after fix |
| `pnpm --filter @cocurrent/server typecheck` | 0 | | |
| `oxlint --deny-warnings apps/server` | 0 | | |
| `prettier --check "apps/server/**/*.ts"` | 0 | | |
| `pnpm lint` (root) | **1** | | **pre-existing, not mine** — see below |

### Baseline failures I fixed (owned path)

`demo-repairs.integration.ts` and `demo-runtime.integration.ts` each had one context test that
predates the current contract: neither supplies `getContextEligibility`, so `readContext` correctly
refuses with `ELIGIBILITY_UNAVAILABLE`, and both still asserted the superseded nested `{ bundle }`
payload. I updated the assertions to the current contract and loosened nothing; the source is
unchanged.

**These were my own earlier decision coming back.** After the context change I chose not to re-run
the database suites, reasoning that the context path performs no database work. That was true of
the code path and wrong about the tests, which exercise `readContext` through the integration
project. The rule I should have applied: "this code path does no I/O" does not imply "no I/O test
covers it."

### Pre-existing failure I did not touch

`pnpm lint` fails on three `unicorn(no-array-sort)` warnings in
`packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs`. Not my ownership. **Concrete request
to the coordinator:** either replace `.sort(` with `.toSorted(` at lines 169, 372 and 549 of that
file, or scope root `lint` to exclude `proof/`. Reproducer: `pnpm lint` at `b9fbde4`, exit 1.

## 2. Startup, readiness, migration integrity — 8/8 pass

Probe: `.cocurrent-local/server-readiness/probe-startup.mjs` (real built server, real databases).

| Case | Expected | Observed | |
|---|---|---|---|
| 2.1 unmigrated DB | healthz 200, readyz 503 | `migration ledger absent; run the migration command` | PASS |
| 2.2 migrate from empty | 4 applied, readyz 200 | `0001..0004`, `ready` | PASS |
| 2.3 repeated startup | idempotent | second migrate applied `[]`, still ready | PASS |
| 2.4 missing DB URL | healthz 200, readyz 503, no crash | config problem names the variable | PASS |
| 2.5 wrong/unreachable URL | 503, **no leak** | `error code 28P01` — no host, user, password or db name | PASS |
| 2.6 schema behind disk | 503 | `3 migration(s) pending; schema at 0001, expected 0004` | PASS |
| 2.7 drifted applied migration | 503 + migrate refuses | `CHECKSUM_MISMATCH`; migrate threw `not append-only` | PASS |
| 2.8 route capability | demo routes absent from the product server | `/v1/*` → 501, `/demo/*` → **404** | PASS |

**Liveness and readiness are genuinely distinct**: `/healthz` stayed 200 in every failure mode
above, `/readyz` went 503 with a per-check breakdown. Confirmed again against a **real listener on
port 4411**: `healthz=200`, `readyz=503`, `/v1/snapshots` → `501 CAPABILITY_MISSING`,
`/demo/status` → `404`, and `SIGTERM` shut down cleanly (`msg: "shutting down"`, exit 0).

**Migrations are not applied on boot.** `index.ts` loads config, creates the pool and listens —
nothing else. Schema is a separate `migrate-cli.js` command. Defensible (a replicated web process
mutating schema races itself), but supervision must order the two, and nothing today enforces it.

### Operational finding: the integration suite leaves its database unusable

After a full `test:integration` run, `migrate.integration.ts`'s synthetic `0005_appended.sql`
remains in `cocurrent_migrations`, so a server started against that database reports
`APPLIED_MISSING_FROM_SOURCE` and is **permanently not-ready**. That is why the 4411 listener showed
503. A fresh database per full integration run is therefore mandatory, not merely advisable, and an
operator reusing a test database will see a confusing 503 with no hint that a test fixture caused it.

## 3. Persistence and crash recovery — 7/7 pass

Probe: `.cocurrent-local/server-readiness/probe-recovery.mjs` with
`recovery-child.mjs`. Every "restart" is a genuinely new process; every kill is `SIGKILL` to a PID
I spawned and recorded. Nothing else was signalled.

| Case | Observed | |
|---|---|---|
| 3.1 preparation persists across clean exit | attempt+job+pending survive, 0 results | PASS |
| 3.2 **SIGKILL between preparation and execution** | `signal=SIGKILL`; pending survives, no result | PASS |
| 3.3 new process re-reads and completes | fresh process ran the pending dispatch, 1 result | PASS |
| 3.4 **SIGKILL between execution and persistence** | in-flight result **lost, not half-written**; attempt stays pending and retryable | PASS |
| 3.5 recovery run completes the stranded attempt | 2 results, nothing duplicated | PASS |
| 3.6 **late result from the killed run** | `REFUSED RESULT_ALREADY_RECORDED`; stored status unchanged | PASS |
| 3.7 stale-source demotion after restart | fresh process reports `stale=true` | PASS |

Dispatch idempotency, concurrent duplicate submission, attempt ordering and immutable job/result
identity are covered by the existing package suite (129 integration assertions) and were re-run
green; I did not duplicate them.

**Nothing is stranded silently — but nothing retries it either.** A killed attempt stays pending
and is only picked up because a *later call* reads it. There is no lease, no backoff, no worker. An
unattended deployment needs something to make that call, and today nothing does.

## 4. Backup and restore — 3 pass, 1 absent

Probe: `.cocurrent-local/server-readiness/probe-backup.mjs`. Original data preserved throughout;
the blob directory was **moved aside and moved back**, never deleted.

- **4.1 inventory** — 8 tables plus **1 external filesystem path** referenced from
  `session_snapshots.blobs_dir`.
- **4.2 restore into a second fresh database** — real `pg_dump` → `cc_sr_a1_restore`; all 8 table
  counts identical; source untouched. PASS.
- **4.3 a database-only backup is NOT sufficient** — restored rows resolve happily from the
  database while the bytes they name are absent. `pg_dump` does not carry `blobs_dir/<sha256>`.
  Database and blob directory must be captured **together**; captured at different instants they
  can reference each other's missing halves.
- **4.4 retention / GC — ABSENT, recorded as absent rather than passed.** No retention table, no
  GC job, no size cap on the `manifest`/`result`/`projection` JSONB columns, no cap on the blob
  directory. `attempts`, `attempt_results` and `session_snapshots` grow without bound.

## 5. Deployment plan

`infra/server-readiness.md` (committed): exact entrypoint and environment, persistent data
inventory, supervision/restart behaviour, readiness probe semantics, failure visibility, and the
smallest wiring patch for the route gap — **proposed, not applied**, because mounting the demo
credential model (a single shared loopback file token) onto the product server is a product
decision, not a defect fix. It also states explicitly that one docker-compose PostgreSQL is not the
product stack, mounts no Docker socket, and fabricates no per-user auth.

## 6. Repository-scale limits

Honest bounds, not measured at scale:

- **Unbounded growth.** Every attempt, result and snapshot manifest is retained forever, JSONB
  uncapped, blobs uncapped. At repository scale this is the first thing that breaks.
- **One job at a time, per process.** `runCurrent` serializes on a single in-process chain. Two
  server processes would each hold their own chain — the database prevents duplicate *ordinals*,
  but nothing prevents two processes executing the same pending dispatch concurrently. **Not
  tested; a genuine multi-process gap.**
- **Whole manifests in memory.** Admission reads each manifest as JSONB and hashes every staged
  blob per capture. Fine for two participants and one file; unmeasured for a real repository.
- **No pagination anywhere** — `readStatus` history is a fixed `LIMIT 10`; nothing else pages.
- **Windows/WSL2: not executed.** Separate gate.

## Not run / not claimed

- No push, PR, merge or remote deployment.
- Root `pnpm test` was **not** run as a whole: it includes packages whose suites drive Docker, and
  the dispatch told me to inspect rather than invoke it blindly. I ran the server package's gates
  directly. `@cocurrent/companion`'s `typecheck` is confirmed a literal no-op (`node -e "console.log(...)"`).
- No native invocation, no container execution of a runner, no capture watcher. Injected runners
  in these probes are **labelled test doubles** and are not execution evidence.
- Lead approval was never manufactured. Fixtures use `approvedBy: "SYNTHETIC-SERVER-READINESS"`.

## Precise next integration action

1. **Decide the deployment unit.** Either apply the wiring patch in `infra/server-readiness.md`
   §2 so `index.js` can serve `/demo/*` behind its existing bearer check, or declare the launcher
   the deployment unit and stop describing `index.js` as the server. Until then there is no
   deployable product server.
2. **Fix or scope the root lint failure** in `packages/adapters/proof/cap-01/` (three
   `.sort(` → `.toSorted(`).
3. **Make a fresh database per integration run mandatory** in the suite's own documentation, or
   have `migrate.integration.ts` clean up its synthetic `0005` fixture.
4. Then: retention/GC, and a multi-process execution guard before any second server process exists.
