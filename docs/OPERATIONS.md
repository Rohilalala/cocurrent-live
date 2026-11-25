# Hosting and development operations

## Physical topology
The Windows Legion Go hosts the PRODUCT API, PostgreSQL, blob volume and single runner through Docker/WSL2. It does not host the five AI agents. Each developer's own laptop runs their native client and worktree companion. Aditya, Aditya Jee and Aditya 2 share a laptop but have isolated worktrees and runtime bindings. Three other laptops host Satyam, Priyanshu and Aayush independently.

## Windows host preparation
Confirm 16GB RAM, SSD free space, supported Windows build, virtualization enabled, WSL2 and Docker Desktop Linux containers. Keep the machine plugged in and disable sleep during the demo. Store working container data and runner repositories in the WSL2 Linux filesystem rather than a Windows-mounted source directory for more predictable filesystem behavior. Set a reviewed WSL memory budget, leaving Windows headroom, and reboot WSL after changing its settings. The planning package does not modify this PC.

Initial allocation target: 8GB total WSL budget; PostgreSQL 1GB, API 512MB, runner control 512MB, one test job 2GB/2 CPU, remaining space for Docker/OS/cache. These are starting budgets, not measured capacity. Runner command timeouts default 120 seconds; log cap 2MB/attempt; PID cap 256. Compose must set real resource limits, not comments. Measure memory pressure and lower concurrency/fixture cost rather than allowing unlimited jobs.

## Deployment deliverable
Aditya provides infra/compose.yaml, .env.example with variable names only, healthchecks, migrations, named volumes, image digests and local setup instructions. Aditya 2 supplies a constrained runner image/profile and validates isolation. The operator configures local secrets outside Git. API listens only on the private interface; TLS certificate trust must be installed on clients. No model API key field is needed.

Required operator commands after implementation: `docker compose -f infra/compose.yaml config`, `docker compose -f infra/compose.yaml up -d`, and the shipped local health/doctor command. The product host stack remains an FND-03 deliverable and does not exist yet; do not instruct the user to run nonexistent infrastructure as if ready now.

As of FND-01 infra/compose.yaml exists but describes the per-worktree DEVELOPMENT database only: one PostgreSQL 17.6-alpine service, bound to 127.0.0.1, with a healthcheck, a named volume and a 1GB/1CPU limit. It does not yet run the API, the runner or blob storage. Always pass a per-agent project name, because two worktrees on the shared laptop would otherwise share containers and volumes:

```sh
cp infra/.env.example infra/.env      # fill in locally; infra/.env is gitignored
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml config
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml ps   # wait for healthy
COCURRENT_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5433/DATABASE pnpm migrate
```

The API exposes `GET /healthz` (process alive, touches no dependency) and `GET /readyz` (503 with a per-check breakdown of config, database and migrations until every prerequisite is present). A shipped `doctor` command is still an adapter deliverable and does not exist; readiness is the operator's current check.

## Failure detection
CC-016, in the shipped entry point `apps/server/dist/pilot-serve-cli.js` (`src/operability.ts`). Provider-neutral and local: the server sends nothing anywhere; a scraper pulls and a probe runs outside. No scraper, rule evaluator, dashboard, pager or contact list exists yet (CC-013); everything below is prepared, and only the local tests listed at the end have exercised it.

| Signal | Where | Meaning |
|---|---|---|
| Liveness | `GET /healthz` | Process answers. Touches no dependency; restart on failure only. |
| Readiness | `GET /readyz` | 200 only when config, database, migrations and verification all pass; 503 with the per-check list otherwise. A database outage makes it 503 and it recovers by itself; the process stays up. |
| Readiness gauges | `cocurrent_ready`, `cocurrent_readiness_check{check}` | The same checks as `/readyz`. |
| Requests | `cocurrent_http_requests_total{route,method,status,code}`, `cocurrent_http_request_duration_seconds{route,method}` (histogram, buckets 5 ms to 10 s) | `route` is the route TEMPLATE (`unmatched` for no route); `code` is the error envelope's code. |
| Database pool | `cocurrent_db_pool_connections{state}`, `cocurrent_db_pool_waiting_requests`, `cocurrent_db_pool_errors_total` | Pool exhaustion and dropped connections. |
| Verification queue | `cocurrent_verification_queue_depth`, `cocurrent_verification_queue_oldest_age_seconds` | Current prepared dispatches with no stored result, host-wide. |
| Scheduler | `cocurrent_scheduler_events_total{event,status}` | `executed` (with run status), `degraded`, `retrying`, `superseded`, `ownership`, `draining`, … |
| Freshness | `cocurrent_room_participants{presence}`, `cocurrent_room_heartbeat_age_max_seconds`, `cocurrent_room_transport_lag_max_events` | Active participants of open rooms by observed companion presence (45 s stale, 90 s absent, as `presenceOf`), the oldest heartbeat, and the largest gap between a room's event head and a companion's transport receipt. |
| Exclusions | `cocurrent_room_exclusions{reason}` | Participants excluded from open rooms' current candidates, by reason (every reason always present, 0 when none). |
| Release | `cocurrent_build_info{release}` | `COCURRENT_RELEASE_ID` (docs/CONFIGURATION.md). |
| Synthetic journey | `probe-cli.js` output: `cocurrent_probe_success`, `cocurrent_probe_step_success{step}`, `cocurrent_probe_step_status{step}`, `cocurrent_probe_step_duration_seconds{step}`, `cocurrent_probe_duration_seconds`, `cocurrent_probe_last_run_timestamp_seconds` | Liveness, readiness and an authenticated context read by a synthetic tenant's device. |

The database-derived gauges are absent (not zero) while the database is unreachable; `cocurrent_readiness_check{check="database"}` says why. All metrics are host-wide aggregates with bounded labels: no project, room, member or device id is a label.

Logs: stdout, one JSON object per line with `time` (UTC ISO-8601), `level`, `release` and `msg`. Every response writes `msg: "request"` with `reqId`, `route` (template), `method`, `status`, `durationMs` and, for a refusal, `code`. `reqId` is a UUID and is the `requestId` the error envelope returns, so a user's error report finds its line. Unexpected errors log their name or code only. Scheduler events stay on stderr (above). Fastify's own request log is off: it carries the raw URL and the client address. The privacy rule (docs/SECURITY.md): no request or response body, header, query string, raw URL, credential, cookie, password, source, note text, file path, host name or pid ever reaches a log line or a metric. `test/operability.integration.ts` proves it with sentinels, and mutating the request-log or route-label code fails that test. Not logged yet: the pseudonymous project or room reference the operations runbook asks for, which needs a pseudonymization decision.

Exposure: `/metrics` and `/readyz` are unauthenticated, like the rest of the operator surface on the private interface. Scrape them over the private network; the ingress must not route them publicly.

Synthetic probe: run `COCURRENT_PROBE_ORIGIN=… COCURRENT_PROBE_CREDENTIAL_FILE=… node apps/server/dist/probe-cli.js` every minute from OUTSIDE the server's host, and hand its Prometheus text to the scraper (for example a node_exporter textfile, written to a temporary file and renamed). Exit 0 all steps passed, 1 a step failed, 2 configuration. A server started with `COCURRENT_COLLAB_VERIFICATION=off` (the product Compose stack) is never ready by design, so there the readiness step, `cocurrent_ready` and the not-ready alert always report failure. The credential belongs to a paired device of a synthetic company and project that holds no customer data; every probe adds one `context.delivered` activity row for that member. The journey is read-only: the save-then-verify half needs a pinned synthetic room, and room pins have no production writer yet.

Alert rules: [infra/alert-rules.yaml](../infra/alert-rules.yaml), Prometheus rule-file format, with the operations runbook's proposed thresholds (core journey failing 5 min, probe missing, 14.4× and 6× budget burn on a 99.5% objective, not ready, 5xx ratio, context read p95 above 1 s, pool saturation, verification queue older than 2 min for 10 min, scheduler degraded, event delivery gap). The event-gap threshold is a placeholder: no checkpoint budget is agreed. Not covered because nothing emits the signal yet: authority or privacy breach, storage pressure (needs the host exporter and the volume CC-013 names) and backup age (CC-015).

Dashboards (no provider chosen; queries to build them from):

| Panel | Query |
|---|---|
| Traffic and errors by route | `sum by (route, status) (rate(cocurrent_http_requests_total[5m]))` |
| Refusals by code | `sum by (route, code) (rate(cocurrent_http_requests_total{code!=""}[5m]))` |
| p95 latency by route | `histogram_quantile(0.95, sum by (route, le) (rate(cocurrent_http_request_duration_seconds_bucket[5m])))` |
| Availability (30 d) | `avg_over_time(cocurrent_probe_success[30d])` |
| Pool | `cocurrent_db_pool_connections`, `cocurrent_db_pool_waiting_requests`, `increase(cocurrent_db_pool_errors_total[1h])` |
| Queue and runs | `cocurrent_verification_queue_depth`, `cocurrent_verification_queue_oldest_age_seconds`, `sum by (event, status) (increase(cocurrent_scheduler_events_total[1h]))` |
| Freshness and exclusions | `cocurrent_room_participants`, `cocurrent_room_heartbeat_age_max_seconds`, `cocurrent_room_transport_lag_max_events`, `cocurrent_room_exclusions` |

Exercised locally (disposable PostgreSQL, no staging host): `COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project integration test/operability.integration.ts` (database outage through a cut TCP proxy flips readiness and recovers; a dropped idle or mid-transaction connection does not exit the process; queue, freshness and exclusion gauges follow real rows; the probe passes and fails; every metric the alert rules name is emitted; the privacy sentinels) and `corepack pnpm --filter @cocurrent/server exec vitest run --project unit test/operability.test.ts`. Prepared, not exercised: scraping, rule evaluation, firing and acknowledging an alert, recording baseline dashboards, all of which need the CC-013 staging host and an approved provider.

## Recovery and backup
Before migrations take a PostgreSQL backup plus a reference-consistent blob backup. Test restore into a separate namespace, never overwrite the only copy. API startup checks migration version; runner waits for a healthy DB and profile. An API restart replays outbox; a worker restart retries leased jobs idempotently. On disk pressure refuse new snapshots with an actionable error and preserve referenced data. Cleanup defaults to dry-run; no automatic destructive pruning in pilot setup.

## Networking and local developer ports
Runtime IPC uses per-worktree sockets, so two companions need not collide on a TCP port. For development servers use reserved ports: Aditya 4310/5433; Aditya Jee 4320/5434 if running an isolated stack; Satyam 4330/5435; Priyanshu 4340/5436; Aayush 4350/5437. Every Compose stack uses a unique project name cc-<agent>, including on the shared laptop. Named volumes must inherit that project namespace. Do not reuse another worktree's .env or DB just because it is reachable.

## Release checks
Record actual versions and resource peaks. Exercise two participants, then five sessions with one heavy job. Demonstrate offline/reconnect, stale pass invalidation, API restart and a failed check without a PR. If resource limits cause timeout, report incomplete/failed with exact reason; never increase host access or remove isolation silently to make the demo green.

Aditya 2 local setup: separate worktree/branch and .cocurrent-local, Compose project cc-aditya-2, development API 4360 and isolated database 5438. These are assigned conventions, not active reservations.
