# Minimal local-server deployment plan

Scope: local Mac validation only. Windows/WSL2 portability is a **separate, unexecuted gate**.
Written from executed evidence against commit `b9fbde4` (see
`reports/server-readiness/aditya-1/REPORT.md`). This describes an integration candidate; it is not
an approved release.

## 1. Entrypoint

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
- Recommended supervisor: run `migrate` to completion, then start the API with restart-on-failure
  and no automatic schema mutation. There is **no** in-process retry, backoff, or job lease: a
  pending dispatch is only retried because a later call reads it, so an unattended deployment
  needs something to make that call.

## 5. Readiness probe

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

## 7. What this plan does not claim

One `docker-compose` PostgreSQL is **not** the product stack — it is a database for local
validation. No Docker socket is mounted into any API process, no unauthenticated network route is
opened, and no per-user auth exists to fabricate: the demo credential is a single shared loopback
file token, which is a trusted-bootstrap shortcut and not authentication.
