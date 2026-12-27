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

Two listeners. The PUBLIC listener (`COCURRENT_PILOT_PORT`, what a proxy routes) answers `GET /healthz` and a bare `GET /readyz` (`{"ready":true|false}`, 200 or 503, no detail) for an orchestrator or a proxy health check, and 404 for `/metrics`, even with the dashboard's catch-all mounted. The OPERATOR listener (`COCURRENT_OPERATOR_PORT`, off when unset, bound to `COCURRENT_OPERATOR_HOST`, 127.0.0.1 by default; docs/CONFIGURATION.md) answers the detailed `GET /readyz` (the per-check list) and `GET /metrics`. Those carry the release id, cross-tenant totals and readiness detail: never publish or proxy the operator port; scrape it from the host or a private network.

On staging ([STAGING.md](STAGING.md) "Readiness detail and metrics") the operator listener is port 9325 on the pilot container's own loopback: an operator reads `/readyz` and `/metrics` with `docker compose exec`, and nothing else reaches them (`infra/staging-rehearsal.sh` checks the port is unpublished and refuses an edge-network peer). No scraper is attached. One needs a network shared only by the pilot and the scraper, the scrape job named `cocurrent-pilot`, and an operator bind limited to that network; `COCURRENT_OPERATOR_HOST` accepts only `127.0.0.1` or `0.0.0.0`, and `0.0.0.0` also opens the port to the proxy's network, so that needs a server change or a scraper in the pilot's network namespace first.

| Signal | Where | Meaning |
|---|---|---|
| Liveness | public `GET /healthz` | Process answers. Touches no dependency; restart on failure only. |
| Readiness | public `GET /readyz` (bare), operator `GET /readyz` (detail) | 200 only when config, database, migrations and verification all pass, else 503. Answers within 2 s: a database that stopped answering (a partition, `docker pause`) reads as not ready (`readiness: no answer within 2 s`) rather than hanging the probe. One read is shared by every caller for 5 s. A database outage makes it 503 and it recovers by itself; the process stays up. A room that lost its ownership session is that room's condition (Scheduler row), not instance readiness. Route traffic and restart on `/healthz`, never on `/readyz` (Caddy in CC-013 checks `/healthz`). |
| Readiness gauges | `cocurrent_ready`, `cocurrent_readiness_check{check}` | The same checks as `/readyz`. |
| Requests | `cocurrent_http_requests_total{route,method,status,code}`, `cocurrent_http_request_duration_seconds{route,method}` (histogram, buckets 5 ms to 10 s) | Public listener only. `route` is the route TEMPLATE (`unmatched` for no route); `code` is the error envelope's code, or Fastify's/Node's (`FST_ERR_MAX_PARAM_LENGTH`, `ERR_HTTP_REQUEST_TIMEOUT`). `status` is the HTTP status, or `timeout` (the socket idled past the request timeout, no response sent) or `aborted` (the client went away). Requests Node refuses before routing count with `method="unknown"`. |
| Database pool | `cocurrent_db_pool_connections{state}`, `cocurrent_db_pool_waiting_requests`, `cocurrent_db_connections_lost_total`, `cocurrent_db_statement_names_full_total` | Pool exhaustion, connections lost idle or mid-transaction (also logged by code), and connections that reached the named-statement cap (also logged; see below). |
| Verification queue | `cocurrent_verification_queue_depth`, `cocurrent_verification_queue_oldest_age_seconds` | Open rooms' CURRENT prepared dispatches with no stored result (a superseded or closed room's leftover is not queued work). |
| Scheduler | `cocurrent_scheduler_events_total{event,status}`, `cocurrent_verification_rooms{state}` | Events: `executed` (with run status), `degraded`, `retrying`, `superseded`, `ownership`, `draining`, …. Rooms this process verifies by scheduler state (every state always present). A database outage ends each room's ownership session: that scheduler stops for good (`ownership_lost`) and the room is owned again with a fresh one by a backoff timer (1 s doubling to 60 s, with jitter) or its next save or heartbeat, whichever comes first; the advisory lock decides between processes, and a room that closed meanwhile is forgotten. A room that stays `ownership_lost` is refused by another holder or cannot reach the database. `degraded`: a scheduler that gave up retrying. |
| Freshness | `cocurrent_room_participants{presence}`, `cocurrent_room_heartbeat_age_max_seconds`, `cocurrent_room_transport_lag_max_events` | Active participants of open rooms by observed companion presence (45 s stale, 90 s absent, as `presenceOf`; before the first heartbeat the join counts), the oldest heartbeat, and the largest gap between a room's event head and a companion's transport receipt. |
| Exclusions | `cocurrent_room_exclusions{reason}` | Participants excluded from open rooms' current candidates, by reason (every reason always present, 0 when none). |
| Release | `cocurrent_build_info{release,verification}` | `COCURRENT_RELEASE_ID` (docs/CONFIGURATION.md), and `verification="off"` when started with `COCURRENT_COLLAB_VERIFICATION=off`, else `on`. |
| Synthetic journey | `probe-cli.js` output: `cocurrent_probe_success`, `cocurrent_probe_step_success{step}`, `cocurrent_probe_step_status{step}`, `cocurrent_probe_step_duration_seconds{step}`, `cocurrent_probe_duration_seconds`, `cocurrent_probe_last_run_timestamp_seconds` | Liveness, bare readiness and an authenticated context read by a synthetic tenant's device, against the public origin. |

The database-derived gauges are absent (not zero) while the database is unreachable or does not answer within 2 s; `cocurrent_readiness_check` says why. The readiness `SELECT 1` and the metrics query carry a 2 s client-side query timeout and their connection is discarded on failure. On the server, `statement_timeout` (15 s, the request timeout) cancels a statement that runs too long (SQLSTATE 57014) and `idle_in_transaction_session_timeout` (60 s) ends a session left idle inside a transaction; either way the session stays consistent. Migrations lift the statement bound for their own transaction. There is deliberately no client-side query timeout: pg leaves a timed-out session open mid-transaction, and the pool handed it to the next borrower, which could commit a failed request's write or lose an acknowledged one (shown through a frozen proxy). Every transaction helper passes a failed ROLLBACK's error to `release()`, so pg-pool discards a session whose transaction did not end cleanly. So a stalled database (a partition, `docker pause`) delays requests until it answers, and saturates the pool while it lasts: each query waits on its connection, a request for a further connection gives up after the 5 s connect timeout, and Fastify closes a client's request after 15 s while its handler still waits. Nothing is committed or lost out of order. Not verified: a failover that silently drops packets. There a query waits until TCP gives up on its connection; pool connections use keepalive (10 s initial delay, then the kernel's probe interval and count, minutes with Linux defaults), which bounds it. All metrics are host-wide aggregates with bounded labels: no project, room, member or device id is a label.

Named statements (CC-035): `createPool` sends every parameterised statement as a named prepared statement, named by a hash of its text, so each connection parses and plans a text once and then reuses it; before, every call was planned again and planning cost about three times execution ([CAPACITY.md](CAPACITY.md)). Parameterless strings (`BEGIN`, `COMMIT`, `SET LOCAL`, migrations, several statements in one string) keep the simple protocol. The server's SQL is about 430 parameterised texts; the ones built at run time have at most three variants each (an optional `FOR UPDATE` or filter, or a choice of up to three fixed texts). A connection keeps at most 500 names (`STATEMENT_NAME_CAP`) and runs any further new text unnamed; `cocurrent_db_statement_names_full_total` and a warning count each connection that got there, and anything above zero means some code builds SQL text without a bound. Prepared statements live as long as their connection (the pool closes one idle for 30 s) and cost backend memory: about 2.2 MB per connection under the capacity load, about 26 KB per statement. A failed Parse leaves no name behind, and a statement that failed, was cancelled by `statement_timeout`, or ran in a transaction that was rolled back keeps a usable name; a value pg cannot serialize (a BigInt or a cycle in a JSON value) makes pg close the statement on the server while still recording it as prepared, so that connection runs the text unnamed from then on (before, every later call of it there failed with `prepared statement ... does not exist`); the timeouts and the transaction helpers' ROLLBACK and `release(broken)` are unchanged. PostgreSQL re-plans a prepared statement by itself after a schema change. It fails only when the change alters the columns that statement returns (`cached plan must not change result type`), which a running process can meet only when another process migrates under it: the server migrates before it listens, every column list in `src` is explicit, so only a migration that changes the type of a returned column does this. On a checked-out client, that statement then fails on every call on each connection that prepared it before the change (a failed `pool.query` discards its connection instead, so each such connection fails once and a call on a new one works), and `plan_cache_mode` does not clear it (the check is made whatever the plan mode, measured on PostgreSQL 17). Remedy: restart the server, or terminate its database sessions (`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'cocurrent-server'`), after such a schema change, so every statement is prepared again on a new connection; better, restart the server together with such a migration. After five executions PostgreSQL may switch a statement to a generic plan; no hot statement became measurably slower ([CAPACITY.md](CAPACITY.md) "After CC-035"). If one ever becomes slower under a generic plan, `ALTER DATABASE cocurrent SET plan_cache_mode = force_custom_plan` (new connections) plans every call again but keeps the saved parsing, with no release. `COCURRENT_DB_STATEMENT_NAMES=off` (docs/CONFIGURATION.md; read at start by `pilot-serve-cli.js` and `index.js`) runs every statement unnamed, as before CC-035, for when naming itself is suspected; every call is then planned again. Named statements need each pool connection to be one PostgreSQL session: a transaction-pooling proxy in between (PgBouncer in transaction mode) would break them, and none is used.

Logs: stdout carries only JSON lines, one object each with `time` (UTC ISO-8601), `level`, `release` and `msg`; start-up text and scheduler events go to stderr, and the listening line names no interface address. Every request writes `msg: "request"` with `reqId`, `route` (template), `method`, `status`, `durationMs` and, for a refusal, `code`, including router-level refusals (414, bad URL), timed-out and aborted requests. `reqId` is a UUID, returned on every response as `x-request-id` and in error envelopes as `requestId`, so a user's error report finds its line. Every log call passes one gate (`pinoOptions` in `operability.ts`): an error is logged as its code (a SQLSTATE for PostgreSQL) or name, never its message, stack or fields, and a message that is not a short plain phrase (a URL, a path, `host:port`, a quoted value) is replaced with `message withheld`. Fastify's own request log is off: it carries the raw URL and the client address. The privacy rule (docs/SECURITY.md): no request or response body, header, query string, raw URL, credential, cookie, password, source, note text, file path, host name or pid ever reaches a log line or a metric. `test/operability.integration.ts` and `test/operability.test.ts` prove it with sentinels, and mutating the gate, the serializers or the route label fails them. Not logged yet: the pseudonymous project or room reference the operations runbook asks for, which needs a pseudonymization decision.

Synthetic probe: run `COCURRENT_PROBE_ORIGIN=… COCURRENT_PROBE_CREDENTIAL_FILE=… node apps/server/dist/probe-cli.js` every minute from OUTSIDE the server's host, and hand its Prometheus text to the scraper (for example a node_exporter textfile, written to a temporary file and renamed). Exit 0 all steps passed, 1 a step failed, 2 configuration. The origin must be https unless it is loopback; the credential file must be a regular file readable by its owner only (`chmod 600`), as the connector requires; a redirect is a failed step and is never followed. A server started with `COCURRENT_COLLAB_VERIFICATION=off` (the product Compose stack, staging) is never ready by design, so there the readiness step and `cocurrent_ready` always report failure; `cocurrent_build_info{verification="off"}` tells the alert rules, which then ignore the verification readiness check, and compute the journey alert and the budget burn from every probe step but readiness (the `cocurrent:probe_journey_success` recording rule). The credential belongs to a paired device of a synthetic company and project that holds no customer data. What one run writes: liveness and readiness nothing; the context read sets that device's `pilot_devices.last_seen_at` (at most once a minute), upserts one `pilot_context_deliveries` row per distinct bundle hash and appends one `pilot_activity` row (`context.delivered`), about 1,440 a day at one run a minute. The journey is read-only: the save-then-verify half needs a pinned synthetic room, and room pins have no production writer yet.

Alert rules: [infra/alert-rules.yaml](../infra/alert-rules.yaml), Prometheus rule-file format, with the operations runbook's proposed thresholds (core journey failing 5 min, probe missing, metrics scrape missing or down, 14.4× and 6× budget burn on a 99.5% objective, not ready, 5xx ratio excluding `/healthz`, `/readyz` and `/metrics`, context read p95 above 1 s, pool saturation, database connections lost steadily for 10 min, verification queue older than 2 min for 10 min, a room in `ownership_lost` for 15 min (a ticket: short losses heal themselves), a room `degraded` for 10 min, event delivery gap). Their `promtool test rules` cases are `infra/alert-rules.test.yaml`; CI runs `promtool check rules` and `promtool test rules` from the pinned `prom/prometheus` image, `test/operability.test.ts` runs them locally when `promtool` is on PATH, and `test/operability.integration.ts` checks that every label value a rule matches on is one the server or probe emits. The event-gap threshold is a placeholder: no checkpoint budget is agreed. The scrape-missing rule assumes the scrape job is named `cocurrent-pilot`. Not covered because nothing emits the signal yet: authority or privacy breach, storage pressure (needs the host exporter and the volume CC-013 names) and backup age (CC-015).

Dashboards (no provider chosen; queries to build them from):

| Panel | Query |
|---|---|
| Traffic and errors by route | `sum by (route, status) (rate(cocurrent_http_requests_total{route!~"/healthz\|/readyz\|/metrics"}[5m]))` |
| Refusals by code | `sum by (route, code) (rate(cocurrent_http_requests_total{code!=""}[5m]))` |
| p95 latency by route | `histogram_quantile(0.95, sum by (route, le) (rate(cocurrent_http_request_duration_seconds_bucket{route!~"/healthz\|/readyz\|/metrics"}[5m])))` |
| Availability (30 d) | `avg_over_time(cocurrent_probe_success[30d])` |
| Pool | `cocurrent_db_pool_connections`, `cocurrent_db_pool_waiting_requests`, `increase(cocurrent_db_connections_lost_total[1h])` |
| Queue and runs | `cocurrent_verification_queue_depth`, `cocurrent_verification_queue_oldest_age_seconds`, `sum by (event, status) (increase(cocurrent_scheduler_events_total[1h]))` |
| Freshness and exclusions | `cocurrent_room_participants`, `cocurrent_room_heartbeat_age_max_seconds`, `cocurrent_room_transport_lag_max_events`, `cocurrent_room_exclusions` |

Exercised locally (disposable PostgreSQL, no staging host): `COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project integration test/operability.integration.ts test/pool.integration.ts` (a database outage through a cut TCP proxy flips readiness and recovers; a frozen proxy, as a partition, answers not ready within the deadline and leaves no connection stuck; closed rooms and superseded dispatches are not queued work; queue, freshness and exclusion gauges follow real rows; the probe passes and fails; every metric the alert rules name is emitted; the privacy sentinels; a room-locked write stalled longer than any statement bound commits once the database answers and no session is left in a transaction; a room whose ownership session the database cut is owned again by a timer with no touch, or by its next touch, by one scheduler in-process and one owner across two verifiers, and verifies again; a lost room that closed is forgotten; a re-acquire that failed while the database was down is retried; `close()` waits for a lost room's run and takes no ownership once begun; a run cancelled by the loss or by a shutdown runs again in a fresh private directory with the real runner (container stage injected); in `pool.integration.ts`, a dropped idle and a dropped mid-transaction connection do not exit the process and are each reported once, and a connection reset during the ownership lock query is a refusal, not an exit), `corepack pnpm --filter @cocurrent/server exec vitest run --project unit test/operability.test.ts test/probe-cli.test.ts`, and the shipped entry point in `test/pilot-serve-verification.e2e.ts` (public `/metrics` 404, bare public `/readyz`, operator detail, a counted timeout, JSON-only stdout, the operator listener on loopback while the public one is `0.0.0.0`, and every backend terminated mid-run while a test session holds the room's lock: readiness stays 200 while `cocurrent_verification_rooms{state="ownership_lost"}` is 1, the room owns itself again once the lock is free, and the next save is verified by the real runner). The readiness e2e needs PostgreSQL and an arm64 Docker daemon together, which no CI job has, so it runs locally only. On the staging topology, `infra/staging-rehearsal.sh` (local, Docker): the public `/readyz` bare and `/metrics` 404 through Caddy and from the edge network, the operator port unpublished and refused there, and the operator `/readyz` and one `/metrics` sample read inside the pilot container (`verification="off"`, the release id passed through). Prepared, not exercised: scraping, rule evaluation, firing and acknowledging an alert, recording baseline dashboards, all of which need the CC-013 staging host and an approved provider.

## Too busy (503, 429)

The server answers 503 with `Retry-After` instead of 500 when no database connection is free in 5 s or a room's line is full, and caps each account's large requests (limits and reasons: docs/SECURITY.md, "Load limits"). Companions re-send by themselves. Occasional ones need nothing; a steady stream means something holds room locks or connections for seconds: look for long transactions in `pg_stat_activity`.

## Storage
A new save or upload answers 507 in two cases (docs/SECURITY.md "Storage limits"): the company is at its limit (`COMPANY_STORAGE_FULL`), or the data volume has less than 2 GiB free (`SERVER_STORAGE_FULL`, every company). Below 2 GiB free, almost every other change is refused too (drafts, approvals, threads, settings, pairing): sign-in, heartbeats, running work, removing people, revoking devices, closing rooms and deletes still work (docs/SECURITY.md "Storage limits"). Nothing is lost: companions send the save again by themselves once there is room, and the rooms concerned show that work as left out meanwhile. Uploads by hand are tried again by the person.

See it coming: `cocurrent_data_volume_free_bytes` (alert `CocurrentDiskLow` under 4 GiB) and `cocurrent_company_storage_fullest_ratio` (the fullest company's share; no company is named). Which company, and how much: the operator console lists used and limit per company; a company admin sees their own in Company settings.

What to do:
1. **Expiry** frees old blobs and snapshots ("Operator expiry" below). Run the plan first. The running server notices within seconds of the next refused write; no restart. A lower `--days` frees more.
2. **Deletion** of a project or company the customer no longer wants ("Operator deletion"). The bytes go at the purge, 30 days after the mark; until then they still count.
3. **Raise the limit**: set `COCURRENT_COMPANY_STORAGE_BYTES` and restart the pilot. Check `df` on the data volume first: the limits of all companies together may exceed the disk, and only the 2 GiB floor protects the database then.
4. **Disk low but no company near its limit**: the space went elsewhere on the volume or on the host (database, WAL, backups, logs, images). `docker system df`, `du` on the volumes.

The 2 GiB floor assumes the database is on the same volume, as in both Compose files. It covers PostgreSQL's write-ahead log (up to 1 GB by default) with room to delete and vacuum. If the database is on another disk, watch that disk separately: nothing here measures it.

Counting costs one `lstat` per stored blob: 0.3 s for 50,000 files on a laptop SSD (warm cache), off the event loop, on the first upload after a start and again only when a company is at its limit.

## Operator export
`apps/server/dist/export-cli.js` writes one project's, company's or person's data to a new directory (CC-021). There is no route or dashboard button. **The output holds customer source and personal data in the clear: keep it on an encrypted disk, hand it over on a private channel and delete it after use.** Run it in a one-off container, which goes through the entrypoint (a bare `exec` does not, and has no database URL), with a host directory that uid 1000 can write and nobody else can read:

```sh
install -d -m 700 -o 1000 -g 1000 /srv/cocurrent-export     # once, on a Linux host
docker compose -p cocurrent-pilot -f infra/compose.product.yaml run --rm --no-deps \
  -v /srv/cocurrent-export:/export pilot \
  node apps/server/dist/export-cli.js --project <id> --out /export/<new name>
```

`--company <id>` and `--person <id>` take the place of `--project <id>`; ids are the UUIDs of `pilot_projects`, `pilot_organizations` and `pilot_users`. On staging use its Compose file and project name ([STAGING.md](STAGING.md)). The directory in `--out` must not exist. Exit 0: complete. Exit 1: either the run failed (below), or a stored file was left out because it is missing, does not match its recorded hash, is not a regular file or lies outside the data directory; `manifest.json` then lists each one under `problems` with `complete: false`. Exit 2: wrong arguments or environment, including a repeated flag or an id that is not a UUID. The manifest has the row count of every table and the SHA-256 of every file.

The run also fails, before writing anything, when `COCURRENT_PILOT_DATA_DIR` is not the directory the snapshots were stored in, or a room's `blobs` directory is linked elsewhere; the message names both paths. Run it with the server's own data directory (the image sets it). `backup.sh restore` keeps the path, so nothing changes after a restore; if the data really moved, put it, or a link to it, back at the recorded path.

**Do not deploy or migrate while an export runs.** It holds a read lock on every table it has read until it ends, so a migration that alters one waits for it, and everything that then queues behind the migration waits too.

**A failed or killed run** leaves the new directory with **no `manifest.json`**: it is not an export. It can still hold customer data (`tables/`, `files/`, `blobs/`, a half-copied `*.partial`, or `manifest.json.partial`), so delete it. It adds no activity row, except that a crash or a failed rename in the last step, after the row is committed, leaves a row for a directory with no manifest.

Left out: every password, session, device and pairing verifier and the pairing code; logs, participants' machines and runner directories; and, from a company or project export, what a PM cannot read in the product (private and role-shared uploads, direct and role messages, engineers' team shares, runner output, check commands, reset reasons). A person export keeps what that person wrote. A person export is recorded as a `person.exported` operator action that no route or dashboard shows (read it with SQL on `pilot_operator_actions`), and never in a project's activity log. What each scope holds: [DATA-INVENTORY.md](DATA-INVENTORY.md) §7a. The pilot can keep running.

## Operator expiry
`apps/server/dist/expire-cli.js` removes source and runner output past its period (CC-021). The server deletes nothing by itself and has no timer: run it when you decide to. **It cannot be undone** short of restoring a backup. Run it like the export, in a one-off container, plan first:

```sh
docker compose -p cocurrent-pilot -f infra/compose.product.yaml run --rm --no-deps pilot \
  node apps/server/dist/expire-cli.js                # plan: changes nothing
docker compose -p cocurrent-pilot -f infra/compose.product.yaml run --rm --no-deps pilot \
  node apps/server/dist/expire-cli.js --apply        # removes what the plan lists
```

`--days N` sets the period (default 30, at least 1). Both forms print counts per project id and for sign-in sessions and rate-limit counters, never a path, a name or content; old data that is still referred to is counted as kept, with why. What goes and what stays: [DATA-INVENTORY.md](DATA-INVENTORY.md) §7b. Exit 0: done. Exit 1: it failed or was stopped; run it again. Exit 2: wrong arguments or environment.

It works while the pilot runs, in small batches under each room's lock, and two runs at once are safe. Rows are committed before files are removed, so a stopped run leaves only files, which the next run removes. It refuses a data directory the snapshots were not stored in, as the export does.

- An export running at the same time may list a removed blob as `missing`: run the export again.
- A backup running at the same time fails rather than keep an inconsistent set: take the backup again.
- **After restoring a backup, run it again**: the restore brings back what had expired.

## Recovery and backup
Before migrations take a PostgreSQL backup plus a reference-consistent blob backup. Test restore into a separate namespace, never overwrite the only copy. API startup checks migration version; runner waits for a healthy DB and profile. An API restart replays outbox; a worker restart retries leased jobs idempotently. On disk pressure new bytes are refused and referenced data is kept ("Storage"). Cleanup defaults to dry-run; no automatic destructive pruning in pilot setup.

## Networking and local developer ports
Runtime IPC uses per-worktree sockets, so two companions need not collide on a TCP port. For development servers use reserved ports: Aditya 4310/5433; Aditya Jee 4320/5434 if running an isolated stack; Satyam 4330/5435; Priyanshu 4340/5436; Aayush 4350/5437. Every Compose stack uses a unique project name cc-<agent>, including on the shared laptop. Named volumes must inherit that project namespace. Do not reuse another worktree's .env or DB just because it is reachable.

## Release checks
Record actual versions and resource peaks. Exercise two participants, then five sessions with one heavy job. Demonstrate offline/reconnect, stale pass invalidation, API restart and a failed check without a PR. If resource limits cause timeout, report incomplete/failed with exact reason; never increase host access or remove isolation silently to make the demo green.

Aditya 2 local setup: separate worktree/branch and .cocurrent-local, Compose project cc-aditya-2, development API 4360 and isolated database 5438. These are assigned conventions, not active reservations.

## Operator deletion

Run with the server's `COCURRENT_DATABASE_URL` and `COCURRENT_PILOT_DATA_DIR`, on the server host or
in the pilot container. Without `--apply` it only says what would happen.

```bash
node apps/server/dist/delete-cli.js mark  --project <id> [--apply]   # or --company, --person
node apps/server/dist/delete-cli.js undo  --project <id> [--apply]   # within 30 days
node apps/server/dist/delete-cli.js purge --project <id> [--apply]   # after 30 days
node apps/server/dist/delete-cli.js replay [--apply]                 # after a restore, or a stopped purge
```

For the 30 days a marked person's name stays on what they wrote and did. Lists of current or waiting
people (members, teams, the approver slot, access requests) leave them out; histories (company,
settings, approver appointments) and who was in a room call them "Deleted person", as after a purge.
Migration 0022 runs with the server stopped, as every migration does.

A marked project or company keeps its name for the 30 days: its own company's admins are told the
name is already used. Purging a company does not delete accounts; delete a person separately.
Operator accounts cannot be marked. An undo ends any project membership, team place, approver role
or device whose person has since left the company or been deleted, and reports the counts. A
disabled account keeps its places: it cannot sign in or use a device, and enabling it finds them.
Since migration 0022 an export's files for companies, projects, company members and devices are named
`pilot_organization_records`, `pilot_project_records`, `pilot_company_member_records` and
`pilot_device_records`.

Exit 0 done, 1 refused or failed, 2 usage. A purge that stopped half way is finished by running it
again. Export first if the customer wants their data (`export-cli`); an export of a marked project,
company or person still works. What is removed and kept: [DATA-INVENTORY.md](DATA-INVENTORY.md) 7c.
