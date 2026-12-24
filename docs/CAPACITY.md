# Capacity (CC-023, R18)

**This is a laptop baseline, not a target-host result.** Every number below was measured on one developer laptop running Docker Desktop beside other agents' containers and test suites, with the staging shape's container limits imitated by Docker. It shows how the shipped pilot behaves and where it first runs out under a declared load; it does not show what the staging or production host will sustain. R18 stays open until the same command runs on the target host.

## What is measured
The shipped entry point (`apps/server/dist/pilot-serve-cli.js`, in the image `infra/Dockerfile` builds, verification off as in `infra/compose.product.yaml`) over its real HTTP API only. The load driver is `apps/server/test/support/pilot-load.ts`, run by `apps/server/test/pilot-load.capacity.ts` in the existing `test:capacity` project beside A46 (`collab-m8-capacity.capacity.ts`, the in-process five-companion run with the Docker runner). It never touches the server's database: a separate seed step writes a labelled fixture and a credential file, a separate cleanup step removes it, and the load step needs only an origin, the operator listener's origin and that file.

Measurement sources: client-side latency of every request (send to parsed body, by route template), the server's own `/metrics` scraped every 5 s from its operator listener (pool gauges, request histograms, room gauges), read-only `pg_stat_activity`, `pg_locks`, `pg_stat_statements` (with planning time), `pg_stat_database` and `pg_stat_wal`, `docker stats` for both containers, host load average, the driver's own event-loop delay, and the macOS power log. Room verification, the runner and its queue are not exercised: the staging shape serves without verification (`COCURRENT_COLLAB_VERIFICATION=off`), so `/readyz` is 503 by design and the verification gauges stay at zero.

## Rerun on a real host
Every command below is one action, named by `COCURRENT_LOAD_ACTION` (`seed`, `load` or `cleanup`). Any `COCURRENT_LOAD_*` variable that action does not read, such as a cleanup URL left set from an earlier command, makes it refuse with nothing done. Unset, with no `COCURRENT_LOAD_*` variable at all, nothing runs and the command says so.

Seed and cleanup first print the cluster they reached: host, port, database name and `pg_control_system().system_identifier`. They then refuse unless `COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER` equals that identifier. Database names cannot tell deployments apart, because staging, the product stack and every rehearsal call theirs `cocurrent`. So run the command once without the identifier, read it from the output (that run writes nothing), and run again with it.

Seed once, from a machine that reaches the target's database (an SSH tunnel to staging's private PostgreSQL), after the server has started and migrated it. The seed only adds rows; it never resets anything. It refuses a database that already holds organizations that are not synthetic (see "Seeding beside real tenants" below). The credential file is reserved (created 0600, exclusively) before the first query, so an existing file stops the seed before it touches the database. Every synthetic username starts with `cc023:`, which the product cannot create (usernames are `[a-z0-9._-]`), and every synthetic organization's name starts with it and was created by such a user.

```sh
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
corepack pnpm install --frozen-lockfile && corepack pnpm build
COCURRENT_LOAD_ACTION=seed COCURRENT_LOAD_SEED_DATABASE_URL=postgresql://… \
  COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER=<printed by the first run> \
  COCURRENT_LOAD_CREDENTIAL_FILE=/abs/cc023-fixture.json COCURRENT_LOAD_TENANTS=64 \
  corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
```

**Seeding beside real tenants (a shared database such as staging).** Add `COCURRENT_LOAD_ALLOW_REAL_TENANTS=1` to that command, and only after reading the identifier it printed: this is the case where every later step has to tell synthetic tenants from real ones. The cleanup below then defaults to retiring them in place.

Then the one command, from the load machine, parameterised by origin, credential file and exactly one metrics source. `/metrics` is served only by the operator listener (`COCURRENT_OPERATOR_PORT`; the public port answers 404), which must never be published or proxied. `COCURRENT_LOAD_METRICS_ORIGIN` fetches it where the listener is reachable (the laptop rehearsal publishes it on loopback). `COCURRENT_LOAD_METRICS_COMMAND` runs a shell command per scrape that prints it and exits 0. The run stops at once if the first scrape fails or carries no pool gauge, and fails if any later scrape does:

```sh
COCURRENT_LOAD_ACTION=load COCURRENT_LOAD_ORIGIN=https://staging.example \
  COCURRENT_LOAD_METRICS_COMMAND='ssh <staging host> ~/cc023-metrics' \
  COCURRENT_LOAD_CREDENTIAL_FILE=/abs/cc023-fixture.json \
  corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
```

**Reading staging's metrics (supported, not yet rehearsed).** On staging the operator listener answers only on the pilot container's own loopback, with no published port (docs/STAGING.md "Readiness detail and metrics"). Read it the way that document does, one `docker compose exec` per scrape, over SSH. Nothing listens on any TCP port, nothing is published, and no staging file changes. Install this on the host as `~/cc023-metrics` (mode 0700), with the staging inputs exported as for the other `$c exec` commands there:

```sh
#!/bin/sh
cd /path/to/staging && exec docker compose -p cocurrent-staging -f compose.staging.yaml exec -T pilot \
  node -e 'fetch("http://127.0.0.1:9325/metrics").then(async (r) => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()); })'
```

Each scrape is one SSH session plus one `exec`. SSH connection sharing (`ControlMaster`/`ControlPersist`) keeps that well inside the driver's 10 s scrape bound.

Afterwards clean up the synthetic tenants, or they stay forever: 320 participants left joined to open rooms, whose heartbeat-age and absent-participant metrics then grow without end. The cleanup works on every `cc023:` tenant in one transaction, or changes nothing. It first locks the marked organizations, projects and users (`FOR UPDATE`, which conflicts with the key-share lock any new membership, device or project referencing them takes). It then refuses if a real user is a member of a marked company or project, or a marked user belongs to an unmarked one. That lock means no one can be added to a marked tenant between that check and the change. It has two modes:

- **SOFT, the default whenever the database holds any real organization.** It deletes nothing and sends no trigger statement. It ends the marked participations, closes the marked rooms, revokes the devices, disables the users and renames the organizations `cc023:retired:…`. The synthetic participants then no longer count in the room gauges (active participants of open rooms), and their credentials are refused. The report lists what was changed and every marked row left behind, per table.
- **HARD, deleting every marked row so each table is back at its count from before the seed.** It runs by default only where no real organization exists (the rehearsal). Beside real tenants it needs:
  - `COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE=1`;
  - the system identifier a second time, in `COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER`;
  - the plan's hash, in `COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN`. By default HARD only prints its plan and stops, changing nothing. The plan lists the organizations, users and rows per table it would remove, the system identifier, and a hash of all of that. The delete runs only with that hash, so it can only follow a plan the operator has seen. A plan that changed in between (more rows, another tenant) prints again instead.

  It refuses if any real row points at a marked one (every foreign key is checked, not only memberships), or if a real user's operator action is filed under a marked company. Such a row is a real operator's audit record, and deleting the company would delete it.

  Four tables refuse `DELETE` by trigger: approved specification revisions, proposals, reference documents and check profiles. HARD disables each of those triggers only around its own `DELETE` inside the transaction. `ALTER TABLE … DISABLE TRIGGER` takes a SHARE ROW EXCLUSIVE lock, held until COMMIT. Reads of those tables are never blocked, and every write to them waits until the transaction has committed with the triggers on again, so nothing is ever written unguarded.

Both modes bound their locks for live traffic: 3 s per lock wait (`lock_timeout`), 4 s per statement (`statement_timeout`), and 10 s for the whole transaction, checked before every statement. Past any of these it rolls everything back. Several waits therefore cannot add up past the live pool's 15 s statement timeout.

Measured once, on a throwaway database (PostgreSQL limited to 1 CPU, busy laptop): HARD cleanup of 64 tenants after a 30 s-step ladder took about 0.6 s. That run had 11,320 rows: 1,581 snapshots, 2,541 events, 320 participants. Its longest statement took 138 ms. A full run admits about 9,300 snapshots, roughly six times as many, which still fits those bounds. Both modes print a JSON report: mode, system identifier, plan hash, organizations, users, rows deleted or changed and left behind per table, the longest statement, and the room stores (`collab/<room>` under `COCURRENT_PILOT_DATA_DIR`) holding the uploaded blobs. Those are files the database cannot remove: delete them on the host.

```sh
COCURRENT_LOAD_ACTION=cleanup COCURRENT_LOAD_CLEANUP_DATABASE_URL=postgresql://… \
  COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER=<printed> \
  corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
```

`apps/server/test/pilot-load-fixture.integration.ts` (CI) covers both modes:
- HARD after a load's writes returns every table to its row count from before the seed.
- SOFT beside a real tenant sends no `DELETE` and no trigger statement (every statement is recorded), keeps the triggers enabled before and after, and takes the participant out of the operator `/metrics` room gauges.
- HARD beside a real tenant is refused without the flag and the second identifier, and dry-runs without the plan hash.
- Real rows pointing at marked ones, and real operators' actions filed under a marked company, stop it.
- A synthetic user in a real company, a held lock and a membership being added mid-cleanup all stop both modes within their bounds.
- HARD beside an ACTIVE real tenant leaves every one of its rows in place, compared by row content. That tenant has rooms, participants, snapshots, events, activity, notes, devices, rate limits, settings and their history, an operator action, a draft, a thread, a team, a web session, a pairing, a lead appointment and an access request.

The laptop rehearsal (no real organizations: HARD) checks the row counts after every full load.

The load fails on a cross-tenant item in any page or context read, a duplicated event, an admitted save a room member never received after the drain, or a failed metrics scrape. It also fails on a stable phase in which more than 0.5 % of requests failed (refused saves included), compared unrounded, or that sent no request at all. Refused saves are printed (`CC-023 REFUSED SAVES`) and recorded per step in `result.json`. Latency targets are reported, never asserted.

Raw output goes to `$TMPDIR/cocurrent-load-<time>/` unless `COCURRENT_LOAD_OUT` names a directory: `result.json` (every summary below), `samples.jsonl` (one line per request: route, start, ms, status, code), `scrapes.jsonl`, `db.jsonl`, `journal.jsonl`. Optional: `COCURRENT_LOAD_DATABASE_URL` (read-only sampling through the same tunnel; preload `pg_stat_statements` with `track_planning` on to get statement evidence), `COCURRENT_LOAD_CONTAINER_STATS` (a JSONL file of `docker stats` lines stamped `{"t": ms, "s": …}`), `COCURRENT_LOAD_PHASES`, `COCURRENT_LOAD_STABLE_MINUTES`, `COCURRENT_LOAD_STEP_SECONDS`. The credential file holds device credentials of synthetic tenants: keep it 0600 and off shared storage. The origin is never written into the output.

The laptop rehearsal that produced this document, start to teardown (image from the committed tree, both containers with the staging limits, seed, sampler, three runs, fixture cleanup and row-count check, then teardown). Its containers, network, volume and image all carry a label, and teardown removes only those, then checks each name is gone. `--teardown` re-runs that after an interrupted run:

```sh
infra/capacity-rehearsal.sh /abs/raw-output-dir-outside-the-repository 3
COCURRENT_CAPACITY_QUICK=1 infra/capacity-rehearsal.sh /abs/raw-output-dir   # smoke: 2 tenants, about 3 minutes of load, 1 run
infra/capacity-rehearsal.sh --teardown
```

## Load shape
A tenant is one synthetic company: one project with the account specification and check profile approved (real M2 functions), a PM who is the designated lead, five engineers, one device each, and one room pinned to a synthetic epoch and baseline (labelled fixture: leads and pins have no production writer yet). Four project-wide notes of about 640 characters are published at setup. Each engineer is one session and behaves as the shipped clients do:

| Source (shipped client) | Requests | Nominal interval |
|---|---|---|
| Companion heartbeat | `POST /participants/heartbeat` | 15 s |
| Companion event poll | `GET /rooms/:roomId/events` paged to the head, then `POST /rooms/:roomId/receipts` when the cursor moved | 5 s |
| Companion save | `GET /rooms/:roomId/snapshots/latest`, `PUT /rooms/:roomId/blobs/:sha256` for every overlay file (three files of 3,000 bytes, one changed per save, as the companion re-sends every upsert), `POST /rooms/:roomId/snapshots` | 30 s mean (15–45 s uniform), plus a room-wide burst every 5 min where all five save at once |
| Hook delivery (PreToolUse checkpoint) | `GET /collab/context` (the first one `state=full`); when it wrote something (new events, or a moved delivery vector, as the shipped hook decides), `POST /collab/session-outputs` and `POST /sessions/events`; `GET /context/current` when the pilot bundle changed | 5 s |
| PM | `POST /projects/:projectId/notes` to the PM's own role (moves the context revision for every reader), `GET /projects/:projectId/rooms/:roomId` (room view, the dashboard's live poll) | 5 min, 15 s |

The runs measured below used the driver before three corrections: it read the room view every 30 s, counted a delivery as written only when its event page had items (so only each session's first delivery was reported), and posted `POST /sessions/events` on the first and every 12th delivery. At that model a session sent 0.80 requests per second (4.0 per tenant, measured in the stable phase). By the measured route counts the corrections move that by under 0.02 per session (room view +0.007, events about −0.013, delivery reports about +0.003); they are not remeasured. Each loop of each session never overlaps itself (the companion's rule), so when the server slows, ticks are skipped rather than queued; offered, run and skipped ticks are counted and achieved request rates are reported, never offered ones. Client timeouts are the shipped clients' own: 30 s for companion calls, 5 s for a delivery, 2 s for reports and the refresh read; a timeout is an error. Speed `xN` divides every interval by N, so `t64x2` is 64 tenants (320 sessions) at twice the nominal cadence.

Phases, each followed by a drain (no new ticks, in-flight work finishes, every session pages its room to the head, then the idle pool is read):

- **stable**: one tenant (five sessions, one project) for 15 minutes on a freshly started pilot. Windows: whole run, cold (first minute), warm (minute 2 to 15).
- **ladder**: 1, 2, 4, 8, 16, 32 and 64 tenants at nominal cadence, then 64 tenants at x2, x3, x4, x6 and x8, each 30 s warm-up plus 90 s measured. It stops after the first step that is overloaded (context or save p95 above 5 s, or more than 10 % errors).
- **recovery**: back to one tenant at nominal cadence, 30 s plus 90 s.

Targets are the proposed pilot targets of R18: approved-context response p95 at most 1 s (`GET /collab/context` and `GET /context/current`) and lightweight feedback p95 at most 3 s after a stable save. Here "save" is the client-measured chain latest + blobs + snapshot, the server's part of the feedback; the watcher's debounce and capture happen in the companion and are A46's measurement. The idle-runner queue (5 s) and small-profile execution (60 s) targets need verification on and are not measured.

## Host and limits
Apple M5 Pro laptop (15 cores, 24 GiB, macOS 27.2.1, on mains power, awake throughout: the power log shows no sleep or dark wake inside any run), Docker Desktop 29.5.2 with its Linux VM at 8 CPUs and 5.8 GiB, shared with other agents' containers and test suites, so every number is noisy. Pilot: the image `infra/Dockerfile` builds from the committed tree (Node 24.20.0), `--cpus 1 --memory 512m`, `COCURRENT_COLLAB_VERIFICATION=off`, request log on. PostgreSQL 17.6 (`postgres:17.6-alpine`), `--cpus 1 --memory 1g`, default settings plus `pg_stat_statements` with `track_planning`. Pool: the server's own `createPool`, 10 connections. The driver runs on the host (Node 24.20.0) and reaches the pilot through Docker Desktop's loopback port forward; there is no TLS proxy or network distance, so client latency here is server time plus a local forward, a lower bound for any real path. Each run starts on a new database seeded with 64 tenants and a freshly started pilot. Source: see "Raw output" for the commit and image digest of each run.

## Which runs count
The protocol asks for at least three independent runs. Three runs were taken on a quiet host and are the authoritative laptop baseline: run A (the first rehearsal attempt's run 1, 06:49–07:25 UTC) and runs B and C (the second attempt's runs 1 and 2, 08:04–09:16 UTC), each on a new database and a cold pilot, same server code, same driver behaviour. In all three the host's one-minute load average, sampled every 5 s by the driver, stayed at or below 5.5 on 15 cores (the run itself accounts for about 3) except where noted. Foreign containers were recorded only from 09:11 UTC (`host-load.jsonl`); before that, quiet is judged by the load average alone. From 09:12 UTC other agents started PostgreSQL and Compose stacks on the same machine (load 10–12, up to ten foreign containers, `host-load.jsonl`): run C's top ladder step and its recovery step fall in that window and are excluded, so the overload step has two authoritative samples. Discarded and kept only as evidence: the first attempt's runs 2 and 3 (F1 below) and the second attempt's run 3 (taken under outside load, reported last as a non-authoritative comparison). Tables give the median of the counted runs and, in brackets, their minimum and maximum.

## Results: five sessions, one project, 15 minutes
Achieved 4.0 requests per second and no error of any kind in any run. Every offered hook, poll and heartbeat tick ran (900, 900 and 300 per run: exactly five sessions times 15 minutes at 5, 5 and 15 s). Latency in milliseconds, client-measured, all requests of the 15 minutes:

| Route | Samples (3 runs) | p50 | p95 | p99 | max |
|---|---:|---|---|---|---|
| `GET /collab/context` (hook delivery) | 2,700 | 16.7 (15.1–18.4) | 21.4 (21.2–21.8) | 25.6 (24.1–26.9) | 33 (32–35) |
| `GET /context/current` (refresh after a revision change) | 45 | 7.8 (7.0–8.1) | 10.6 (10.3–22.2) | 10.6 (10.3–22.2) | 11 (10–22) |
| Save: latest + 3 blobs + snapshot | 489 | 34.1 (29.5–34.6) | 48.2 (43.5–49.0) | 56.4 (55.8–59.0) | 59 (57–64) |
| `POST /rooms/:roomId/snapshots` | 489 | 7.7 (7.4–7.9) | 11.8 (9.8–12.2) | 20.5 (13.3–21.5) | 22 (14–23) |
| `PUT /rooms/:roomId/blobs/:sha256` | 1,467 | 5.3 (4.7–5.6) | 7.6 (7.6–7.7) | 9.3 (8.1–10.3) | 16 (15–19) |
| `GET /rooms/:roomId/events` | 2,700 | 8.6 (6.0–8.9) | 10.8 (10.5–11.1) | 13.5 (12.6–14.6) | 25 (15–61) |
| `POST /participants/heartbeat` | 900 | 8.3 (7.1–8.8) | 10.9 (10.9–10.9) | 12.1 (11.9–15.2) | 32 (14–87) |
| `GET /projects/:projectId/rooms/:roomId` (room view) | 90 | 16.1 (15.4–17.5) | 19.7 (18.4–20.7) | 34.3 (25.6–37.4) | 34 (26–37) |

Cold (the first minute after the pilot started; it had served only the ~1,930 setup requests) against warm (minutes 2 to 15): context p95 21.4 (21.1–22.3) against 21.4 (21.2–21.8), save p95 55.2 (43.7–57.9) against 48.2 (45.8–49.0). The difference is inside the run-to-run spread; with three samples per cold minute it is not a measured effect. Event delivery (a save admitted to the moment each of the room's five companions held its `snapshot.accepted` event): 2,445 deliveries, p50 2,497 ms (2,300–2,508), mean 2,544 (2,427–2,548), p95 4,800, p99 4,948, none missing, none duplicated. Pilot CPU 1.4 % of its one CPU (1.2–1.8), resident memory at most 63 MiB (62–65) of 512; PostgreSQL CPU 1.8 % (1.4–2.2), at most 80 MiB (76–88) of 1 GiB; pool at most 10 connections, never a waiting request. Drain: nothing was in flight, every session was at its room head within 15–38 ms. The driver's own event-loop delay stayed below 25 ms at p99 (the monitor's resolution is 20 ms), so the client side is not inflating these numbers.

One observation not explained by this data: the same reads are about twice as fast at 64 tenants (context p50 8 ms) as at one tenant (15–17 ms). Plausible causes are the pool closing connections idle for 30 s (at 4 requests per second it held 2.6 connections on average and new backends plan with cold catalog caches) and CPU frequency scaling on an idle VM; neither was tested.

## Results: the ladder
Each step 90 s measured after 30 s of warm-up; "sessions" is concurrent sessions, at the step's cadence.

| Step | Sessions | Runs | Achieved req/s | Context p95 ms | Save p95 ms | Errors % | Pool waiting (max) | Pilot CPU % | PostgreSQL CPU % | Event delivery p50 ms |
|---|---:|---:|---|---|---|---|---|---|---|---|
| t1x1 | 5 | 3 | 4 (4–4) | 23 (21–24) | 40 (38–40) | 0 | 0 | 1 | 2 (1–2) | 1,959 (1,899–2,848) |
| t2x1 | 10 | 3 | 8 (8–8) | 20 (20–21) | 40 (38–49) | 0 | 0 | 2 | 3 (2–4) | 2,533 (2,450–2,970) |
| t4x1 | 20 | 3 | 16 (16–16) | 19 (19–20) | 37 (35–41) | 0 | 0 | 4 (3–4) | 5 | 2,583 (2,427–2,696) |
| t8x1 | 40 | 3 | 32 (31–33) | 18 (18–18) | 35 (35–37) | 0 | 0 | 6 (6–7) | 9 (9–10) | 2,478 (2,472–2,835) |
| t16x1 | 80 | 3 | 64 (63–65) | 17 (17–19) | 33 (32–34) | 0 | 0 | 10 (9–10) | 16 (15–16) | 2,596 (2,569–2,598) |
| t32x1 | 160 | 3 | 128 (126–129) | 13 (13–14) | 30 (28–30) | 0 | 0 | 15 (14–15) | 24 (23–24) | 2,457 (2,437–2,509) |
| t64x1 | 320 | 3 | 256 (255–257) | 11 (11–11) | 24 (23–25) | 0 | 0 | 22 (21–23) | 37 (36–37) | 2,484 (2,425–2,498) |
| t64x2 | 320 | 3 | 510 (507–512) | 17 (14–18) | 31 (26–37) | 0 | 0 (0–16) | 38 (36–38) | 68 (67–68) | 1,257 (1,237–1,271) |
| t64x3 | 320 | 2 | 564 (560–568) | 2,001 (2,001–2,001) | 8,330 (8,232–8,428) | 0.5 (0.3–0.7) | 906 (893–918) | 52 (52–52) | 101 (101–101) | 1,602 (1,600–1,603) |

The ladder stopped after t64x3 in every run (overloaded). Offered load at t64x3 is about 1.5 times t64x2's achieved rate, roughly 765 requests per second (derived: t64x2 skipped no tick, and x3 is 1.5 times its cadence); 564 were served. Across each whole run, 20 % of event-poll ticks and 7 % of save ticks were skipped because the previous one had not finished, nearly all of them in t64x3. The t64x3 percentiles are therefore lower bounds: 52 % of its event polls were skipped, so the slowest work was never offered, and every latency is censored at its client timeout (the refresh read's p95 of 2,001 ms is its 2 s timeout).

**Where the targets are first missed.** Both at the same step, between t64x2 and t64x3: at 507–512 requests per second context p95 is 14–18 ms and save p95 26–37 ms; at 560–568 the refresh read (`GET /context/current`) reaches its 2 s client timeout at p95 (164–209 timeouts per run), `GET /collab/context` has p95 1.6 s and the save chain 8.2–8.4 s. On this shape the pilot saturates at about 560 requests per second, which is 320 sessions at twice the shipped clients' cadence: about 700 sessions at the modelled cadence on this laptop shape (560 requests per second ÷ 0.80 per session), not a target-host figure, with the caveats that compressed cadence concentrates work per room and that the model leaves out the costs listed under "What the model does not cover". The five-session acceptance workload uses under 1 % of that. No intermediate step between x2 and x3 was run.

**Overload behaviour and recovery.** Under overload nothing failed with a server error and nothing was dropped: every route slowed together (p50 1.2–2.4 s for all of them, heartbeats included), the only errors were client timeouts of the two 2 s report/refresh calls, and after the drain every admitted save had been delivered to every room member exactly once (0 missing, 0 duplicated, 0 cross-tenant items, in all runs). Stopping the load, in-flight work finished within 1.4 s and every session had paged to its room head within 3.1–3.3 s (runs A and B; run C's top step is excluded). Back at one tenant, context p95 was 21.3 ms and save p95 42–46 ms, the same as before the ladder.

**Non-authoritative comparison: the same run under outside load.** The second attempt's run 3 (09:16–09:52 UTC) ran while other agents' suites kept the host's load average at 3–11 without this run's share (`host-load.jsonl`). Its low steps match the quiet runs within their spread, but the knee moved down a step: at t64x2 it served 507 requests per second with context p95 1.4 s and save p95 3.7 s (both targets missed), and t64x3 saturated at 465 instead of 560–568, with PostgreSQL again at 101 % and the pilot at 57 %. Correctness counters stayed at zero. That spread is the size of the noise a shared laptop adds near the knee, and the reason a target-host run is needed before any limit is set from these numbers.

## First bottleneck: PostgreSQL CPU, spent on per-statement planning
Evidence, at t64x3 in both authoritative runs unless stated:

- **PostgreSQL is at its CPU limit and the pilot is not.** PostgreSQL averaged 100.7–100.8 % of its one CPU (p95 102–103 %); the pilot 52 % of its one CPU, 130 MiB of 512. At t64x2 PostgreSQL was already at 67–68 %, the pilot at 36–38 %.
- **The wait is the pool queue in front of it.** All 10 pool connections busy for the whole step, 893–918 requests waiting at peak (770 on average). The server's own request histograms put even the heartbeat's median above 1 s (bucket 2.5 s), so time is lost queueing, not in one slow route.
- **No slow statement.** Only the room lock (`SELECT … FOR UPDATE` on the room row) averages above 0.5 ms (0.63 and 0.51 ms), and its time includes waiting for that row lock; every other statement averages below 0.5 ms, and the hottest plans are index scans on cached pages. `EXPLAIN (ANALYZE, BUFFERS)` of the device authentication statement (inside a rolled-back transaction): five index scans, 52 shared buffers hit, none read, execution 0.45 ms, planning 2.46 ms on a fresh backend.
- **Planning costs three times execution, and every call is planned.** At t64x2 (`pg_stat_statements`, `track_planning` on), per 90 s: 7.8–9.1 s of execution and 24.1–25.4 s of planning, against about 61 CPU-seconds of PostgreSQL, because node-postgres sends each parameterised query as an unnamed statement that is parsed and planned again. The driver did not record the `plans` column in these runs, so "`plans` equals `calls`" is not in their raw data; it records it now, and the A/B check below (named statements remove the planning time) is the independent evidence. Execution plus planning is 52–56 % of PostgreSQL's CPU; the rest is parsing, protocol and commit work that `pg_stat_statements` does not attribute.
- **The request mix is statement-heavy.** 12.1 statements per request at t64x2 (13.5 at t64x3) and 2.3 commits per request. Idle-server diagnostic of the same image, per request: `GET /collab/context` 35 statements, the room view 21, `GET /context/current` 14, a snapshot 13, `snapshots/latest` 6, an event page 5, a heartbeat or a receipt 3, a reused blob 2.
- **Every authenticated request writes.** `requireDevice` is an `UPDATE pilot_devices SET last_seen_at = now()` joined across four tables, once per device request, reads included: the largest statement by time (18.6–22.4 % of statement time), with 12.0–12.9 s of planning against 1.45–1.76 s of execution per 90 s at t64x2, and one commit and WAL flush per read (600 WAL syncs per second at t64x2; 5–7 backends waiting on `LWLock:WALWrite` at t64x3).

**Independent check: an A/B on a busy shared machine.** A reviewer reran the same harness in pairs with one change each, on the same laptop while other agents' suites kept it busy, so its absolute numbers are noisier than the runs above and are not a baseline. Pool 10→20 gave no gain. Sending every statement as a named prepared statement removed planning time (32 s → 0.1 s per 60 s at t64x3), cut PostgreSQL CPU per request by 20–45 % and raised throughput 27 % in the cleanest pair, after which the pilot process became the limit at 88–91 % of its CPU. Removing the per-request `last_seen_at` write cut WAL syncs from 319 to 85 per second at t64x1 (about 73 %).

**What should hold on a real Linux host, and what is a laptop artefact.** Expected to hold: PostgreSQL saturating before the pilot, the statement counts per request, planning's share of PostgreSQL time, the write on every authenticated read, and the pool not being the limiter. Laptop artefacts: the absolute requests per second and session figures, and the cost of a commit. Docker Desktop's fdatasync takes about 108 µs; typical cloud block storage takes roughly 0.5–2 ms, so the per-read WAL flush will cost more on a real host, not less.

What this rules out, from the same data: more pool connections (the database behind them has no CPU left, and the A/B saw no gain), an index (the plans are already index scans on cached pages), and a faster pilot process as the first fix (it has half its CPU idle at the knee; it becomes the limit only once planning is gone). What it points to, for CC-035 to measure before and after: fewer statements per request on the hook-delivery path, named (prepared) statements so the hottest ones stop being planned per call, and not writing `last_seen_at` on every read. This document changes none of them.

## Findings outside capacity
**F1: `snapshots/latest` reports the wrong snapshot once a session passes sequence 9 (correctness, not fixed here).** Three queries select `sequence::text` and `ORDER BY sequence DESC LIMIT 1`; PostgreSQL resolves `ORDER BY sequence` to the TEXT output column of that name, so the order is lexicographic and "9" outranks "10" to "99". Reproduced on the rehearsal database: for one session the query returns 9 while the table's maximum is 10, and five concurrent saves built on that answer were each refused `SEQUENCE_CONFLICT`. Affected: `GET /rooms/:roomId/snapshots/latest` (`collab/transport.ts`, the companion's pins and floor), `endParticipation` (`collab/lifecycle.ts`: the contribution retained when a participant leaves or is released can be an older snapshot than its latest), and the checkpoint snapshot of a handoff when no sequence is named (`collab/handoff.ts`). `collab/verification.ts` selects the BIGINT column and is not affected. The running companion masks the first case with its own high-water mark (`apps/companion/src/store.mjs`); a companion that starts with empty local state does not, and spends one refused save per sequence it has to climb: in the first, discarded rehearsal attempt, where a new driver process met a database that already held run 1's snapshots, run 2 recorded 6,379 refused saves (5.4 % of its stable-phase requests failed) and still passed; a stable phase above 0.5 % now fails the run. The driver now mirrors the companion's reservation, and every run gets its own database. Fix (for its owner, not CC-023): alias the text column (`sequence::text AS seq`) or order by `session_snapshots.sequence`, with a regression that admits ten snapshots and reads latest, leaves and hands off.

**F2: mandatory context is full after about ten short project notes.** PM and admin notes are mandatory and never truncated; past `PILOT_RENDER_LIMIT_CHARS` (8,000) every delivery for that member is refused `CONTEXT_TOO_LARGE`, which the hook turns into a blocked prompt. With the account specification approved, an engineer's rendered context was 6,421 characters with 8 project-wide notes of 638 characters and 7,198 with 9 (about 777 per note), and was refused at 8,750 with 11; 10 was not measured. This is the specified behaviour, but it means a PM who publishes a short note a day blocks every session in the project within two weeks. The load shape therefore seeds four project-wide notes and sends its periodic notes to the PM's own role. Not a capacity limit of the host; a product decision for whoever owns the context budget.

## Planning hypotheses against this data
The engineering plan's performance model (kept outside this repository) states its rows as unmeasured hypotheses. What this run says about each:

| Hypothesis | This run |
|---|---|
| Event visibility is dominated by the companion's 5 s poll: mean wait about 2.5 s | **Supported.** Measured mean 2.42–2.55 s at the shipped cadence and p50 1.24–1.27 s at twice the cadence; the server's share is milliseconds. |
| Save to verdict is about 7 s, 4.5 s of it outside delivery | Not measurable: verification is off in the staging shape. |
| A regional path costs three round trips plus about 100 ms of non-network work | Not measurable (loopback). The non-network part measured far below 100 ms at the stable load (context read p50 16.7 ms), so on a real path round trips dominate, as assumed. |
| One query of about 200 ms dominates a 350 ms endpoint | **Contradicted for this workload.** No statement averages above 0.63 ms (the room lock, wait included); database cost is statement count and per-call planning, not one slow query. |
| Changed-only upload cuts wire bytes | **Supported in direction.** The companion re-sends every overlay blob on every save; with three files and one changed, each save sends three times the changed bytes. At these sizes the latency effect is small (blob PUT p50 5.3 ms). |
| More runner lanes raise independent-job throughput | Not measurable: no runner. |
| Speeding up a small share of the work gains little (Amdahl) | **Supported.** At the knee the pilot process used 52 % of its CPU while PostgreSQL was at its limit; a faster Node service would not move the first ceiling. |
| Smaller dashboard assets | Not measured: no browser workload in this shape. |

The source facts the plan builds on hold as stated: the pool is 10 connections per process and is where the queue forms (not what is short of capacity), and the companion's 15 s and 5 s cadence is what sets event visibility.

## What the model does not cover
Each gap, and which way it biases the results above (optimistic: the real clients cost more than modelled):

- **Saves follow file writes, not a timer.** The companion saves 300 ms after a write settles; the driver saves every 30 s on average plus a five-minute room burst. Optimistic for sessions that edit continuously, pessimistic for idle ones.
- **Overlays grow.** A real save re-sends every file changed since the baseline, and each upload is an authenticated write (`requireDevice` updates `last_seen_at`); the driver always re-sends the same three files. Optimistic, increasingly so over a long session.
- **Fresh deliveries were never exercised in the measured runs.** The driver counted a delivery as written only when its event page had items, so after each session's first delivery it never wrote and reported one (`POST /collab/session-outputs`) after a context or room change; it does now, and the measured runs do not include it. Optimistic.
- **Hooks are processes.** A real hook is one process per call with no keep-alive (a new connection, and on a real host a TLS handshake, per call), and calls can overlap when the server is slow; the driver keeps connections alive and never overlaps a session's own hook loop. Optimistic, most of all near overload.
- **Activity reports.** Real hooks post `POST /sessions/events` after every written delivery (`context.prepared` after a pilot bundle change, otherwise `session.active`); the measured driver posted `session.active` on every 12th delivery. Since deliveries were rarely written, the measured runs sent more of these than the shipped hook would: slightly pessimistic (about 0.013 requests per second per session). The driver now posts after every written delivery, always as `session.active`.
- **Every modelled session is busy.** Each modelled session hooks at the 5 s cap without pause; a real idle session makes no hook calls at all. Pessimistic for a population with idle sessions.
- **The dashboard.** The dashboard polls live views every 15 s with cookie authentication; the measured driver read the room view every 30 s with a device credential. Optimistic for the poll rate (the driver now polls every 15 s); the browser authentication path is not measured either way.

## Not exercised, and what a target-host run still needs
Prepared and not exercised: the same command against a real host, TLS and Caddy in front (CC-013), real client geography (India/US) and network loss, room verification and the runner queue (verification off in the staging shape; the queue-delay and execution targets stay unmeasured), the dashboard as a browser workload, a 24-hour soak, and failover during load. The ladder compresses cadence above 64 tenants, which concentrates load per room (more saves per room lock, more events per page) compared with the same request rate spread over more companies.

A target-host run needs: the promoted image on the staging host with its real limits and disk, a database reachable for the seed and the cleanup (an SSH tunnel to staging's private PostgreSQL), a reviewed path to the operator listener for `/metrics` (staging has none yet), the cleanup and removal of the reported room stores after the run, optionally `pg_stat_statements` preloaded with `track_planning` and the tunnel URL as `COCURRENT_LOAD_DATABASE_URL`, host CPU and memory from the host's own exporter in place of `docker stats`, a load machine outside the host in the client's region, and an owner's decision on whether the proposed targets or reduced limits are accepted.

## Raw output
Never committed. In the primary checkout's git-ignored `.cocurrent-local/cc023-capacity-raw/`: `20261126-attempt1-contaminated/` (run A is its `run-1`; its `run-2` and `run-3` are the F1-contaminated runs) and `20261126/` (runs B and C are `run-1` and `run-2`; `run-3` is the non-authoritative run under outside load), each with `manifest.txt` (image digest, commit, host, limits), `containers.jsonl` (`docker stats`), and per run `result.json`, `samples.jsonl`, `scrapes.jsonl`, `db.jsonl`, `journal.jsonl`, the seed and load test logs and the pilot's non-request log lines; `20261126/host-load.jsonl` records the host load average and every running container name every 30 s from 09:11 UTC. Run A's container samples start 30 s into its stable phase (the first sampler died, fixed in `66b856a`). The per-route statement counts come from a separate idle-server diagnostic against the same server code, not from the runs. Harness commits: `058d84c` (driver and fixture), `66b856a` (rehearsal as run for B and C), on a local branch that was not merged; their copies in this history are `31ef356` and `007c7a9`. Runs A, B and C ran the same server code, `d89c1f3`: an earlier copy of CC-016 that served `/metrics` on the public port. The server on `uat` since then serves it only on the operator listener and has other changes; the harness was smoke-tested against it (2 tenants, a few minutes) but these figures were not remeasured on it.

## After CC-035: named statements, a once-a-minute device stamp, fewer delivery reads
The same laptop and container shape as above, measured as A/B pairs against unchanged `uat`. Three changes, in this order:

- **A. Named prepared statements** (`createPool`, `apps/server/src/pool.ts`). Every parameterised statement is sent with a name derived from a hash of its text, so each pool connection parses and plans it once and then reuses the plan. Parameterless strings (`BEGIN`, `COMMIT`, `SET LOCAL`, migrations, several statements in one string) keep the simple protocol. A connection keeps at most 500 names (docs/OPERATIONS.md, "Named statements").
- **B. `last_seen_at` at most once a minute** (`requireDevice`, `apps/server/src/pilot/auth.ts`). Device authentication is a read that also says whether `last_seen_at` is missing or older than 60 s; only then does a conditional `UPDATE` run, so a read commits no write and a burst of requests writes once. The column's readers (device lists, the 30-day "unused" label, the operator's last-activity column, `doctor`) need no finer granularity.
- **C. Two reads instead of two per member** (`deliveryTaskAndRoom`, `apps/server/src/collab/intents.ts`). The room state in `GET /collab/context` read each member's intent and claims one member at a time; it now reads them for the whole room in two statements, in the same snapshot and order. In a five-member room a context read is now 26 statements instead of 35 (statement log of one read).

**Method.** Images from the committed trees of `uat` (`c5930d1`), A (`3ce5e68`), A+B (`cf5eb25`) and A+B+C (`30106f5`). Each run: a new PostgreSQL (1 CPU, 1 GiB, `pg_stat_statements` with `track_planning`), migrated by the pilot, seeded with the 64-tenant fixture, then a freshly started pilot (1 CPU, 512 MiB, verification off), driven by the CC-023 driver from `uat` unchanged. Instead of the full protocol, a short fixed ladder at 64 tenants: three steps of 20 s warm-up and 60 s measured (x1, x2, x3; x2, x3, x4 for C). `uat`, A and A+B ran as a Latin square: three rounds, each build once per round, the order rotated. A+B and A+B+C then ran as three pairs, the order flipped each pair. Other agents' test suites and containers ran on the machine throughout. "Host load" is the one-minute load average, sampled every 5 s and averaged over the measured window. Each cell is the median of the runs (minimum–maximum). The per-request measures (planning, execution and PostgreSQL CPU per request, WAL syncs) moved far more than their run-to-run spread and are the result. Throughput and p95 are supporting evidence, noisy near the knee.

`uat`, A and A+B (Latin square, three rounds):

| Step | Build | Runs | Host load | req/s | Context p95 ms | Planning ms/req | Execution ms/req | Statements/req | PostgreSQL CPU ms/req | PostgreSQL CPU % | Pilot CPU % | WAL syncs/s |
|---|---|---:|---|---|---|---|---|---|---|---|---|---|
| t64x1 | uat | 3 | 3.3 (3.3–6.8) | 254 (252–258) | 13 (12–14) | 0.537 (0.502–0.539) | 0.178 (0.168–0.195) | 12.3 (12.2–12.4) | 1.43 (1.40–1.46) | 36 (35–38) | 25 (24–26) | 312 (311–325) |
| t64x1 | A | 3 | 7.0 (6.1–7.0) | 253 (251–258) | 17 (13–20) | 0.034 (0.020–0.041) | 0.272 (0.252–0.288) | 12.3 (12.2–12.4) | 0.87 (0.82–0.88) | 22 (21–22) | 30 (30–32) | 314 (305–321) |
| t64x1 | A+B | 3 | 3.7 (3.7–4.4) | 255 (255–256) | 10 (9–12) | 0.023 (0.019–0.031) | 0.200 (0.191–0.212) | 12.3 (12.3–12.3) | 0.63 (0.61–0.69) | 16 (16–18) | 24 (23–27) | 83 (83–85) |
| t64x2 | uat | 3 | 4.9 (4.8–5.1) | 511 (510–511) | 171 (16–904) | 0.796 (0.589–0.812) | 0.299 (0.173–0.315) | 12.3 (12.3–12.3) | 1.60 (1.38–1.67) | 82 (70–85) | 47 (41–49) | 571 (565–587) |
| t64x2 | A | 3 | 6.9 (4.9–7.5) | 509 (504–511) | 15 (13–29) | 0.001 (0.001–0.002) | 0.261 (0.212–0.272) | 12.3 (12.2–12.4) | 0.76 (0.66–0.83) | 39 (34–42) | 49 (42–54) | 583 (564–589) |
| t64x2 | A+B | 3 | 3.2 (3.1–5.9) | 510 (507–514) | 13 (13–14) | 0.001 (0.001–0.002) | 0.196 (0.178–0.217) | 12.3 (12.2–12.3) | 0.58 (0.52–0.63) | 30 (27–32) | 39 (38–45) | 160 (156–161) |
| t64x3 | uat | 3 | 5.6 (5.0–7.2) | 539 (501–550) | 2001 (2001–2001) | 1.139 (1.058–1.255) | 0.406 (0.376–0.468) | 13.7 (13.6–14.0) | 1.87 (1.83–2.02) | 101 (100–101) | 56 (54–57) | 542 (510–548) |
| t64x3 | A | 3 | 6.8 (6.4–7.0) | 763 (758–765) | 33 (22–58) | 0.001 (0.001–0.001) | 0.244 (0.220–0.244) | 12.3 (12.3–12.3) | 0.70 (0.65–0.75) | 53 (49–57) | 63 (61–65) | 836 (804–840) |
| t64x3 | A+B | 3 | 6.8 (4.4–8.2) | 760 (759–763) | 30 (18–1716) | 0.001 (0.001–0.001) | 0.211 (0.179–0.255) | 12.3 (12.2–12.4) | 0.62 (0.53–0.72) | 48 (40–55) | 58 (52–70) | 228 (227–232) |

What the pairs show (median of the per-round changes, the three rounds in brackets):

- **A removes planning.** Planning per request fell 94 % at x1 (92–96 %) and 99.8–99.9 % at x2 and x3; plans per call fell from about 0.9 to 0.015 at x1 and 0.001 at x2 and x3 (what is left is new connections after the pool closed idle ones, and re-plans after autovacuum's `ANALYZE`). PostgreSQL CPU per request fell 40 % at x1 (39–41 %), 53 % at x2 (40–61 %) and 63 % at x3 (62–65 %). At x3, where `uat` saturates PostgreSQL (101 %), A served 42 % more (38–53 %): 763 requests per second, all of the offered load, with PostgreSQL at 53 % and context p95 33 ms instead of the 2 s client timeout.
- **Execution did not get worse where it matters.** Per statement, over each whole run, no statement whose mean execution exceeds 0.02 ms became more than 1.13 times slower under A. Execution per request did rise at x1 (0.18 → 0.27 ms, +50 % in each round), spread over most statements by a few microseconds each, and fell at x3 (−46 %, where `uat` includes lock waits). A's x1 windows also had the highest host load in every round (6.1–7.0 against 3.3–6.8 for `uat` and 3.7–4.4 for A+B), and A+B, which includes A, executes in 0.20 ms there; the cause was not investigated further. Either way the rise is a fifth of the planning removed.
- **Generic plans.** After five executions PostgreSQL may keep a generic plan; `plans` per statement (60–120 against thousands of calls) shows it did for nearly every hot statement. `EXPLAIN (GENERIC_PLAN)` of the 40 most-called statements on the seeded database: the statements on the tables that grow (events, snapshots, messages) use their indexes; sequential scans appear only on tables of at most a few hundred rows in this fixture (projects, rooms, participants, leads), where the planner picks them for any parameter. The one plan worth watching is the event page: its generic plan reads the room's events after the cursor through a bitmap scan and sorts them, rather than an ordered index scan that stops at the limit, so its cost grows with the events a room retains. No `plan_cache_mode` change is needed now.
- **B removes the per-read WAL flush.** WAL syncs per second fell 74 % at x1 (72–74 %: 314 → 83), 73 % at x2 (583 → 160) and 72 % at x3 (836 → 228). PostgreSQL CPU per request fell another 26 % at x1 (22–27 %), 21 % at x2 (17–29 %) and 10 % at x3 (−30 to +12 %). Commits per request did not change: a read is still a transaction; it no longer writes a WAL record or waits for a flush.
- **Memory.** Prepared statements cost backend memory: at the end of an A or A+B run each pilot backend held 5.9–6.1 MiB against 3.6–3.8 MiB on `uat`, about 2.2 MiB for the roughly 85 statements the load uses, about 26 KB each. PostgreSQL's container peaked at 115–142 MiB against 86–108 MiB.

A+B against A+B+C (three pairs):

| Step | Build | Runs | Host load | req/s | Context p95 ms | Planning ms/req | Execution ms/req | Statements/req | PostgreSQL CPU ms/req | PostgreSQL CPU % | Pilot CPU % | WAL syncs/s |
|---|---|---:|---|---|---|---|---|---|---|---|---|---|
| t64x2 | A+B | 3 | 4.8 (4.5–6.2) | 511 (508–511) | 12 (11–13) | 0.013 (0.013–0.014) | 0.198 (0.195–0.205) | 12.3 (12.3–12.3) | 0.60 (0.59–0.62) | 30 (30–31) | 43 (41–44) | 158 (154–158) |
| t64x2 | A+B+C | 3 | 7.5 (5.5–13.5) | 509 (506–511) | 81 (11–421) | 0.016 (0.013–0.033) | 0.231 (0.212–0.428) | 10.0 (10.0–10.1) | 0.64 (0.58–0.99) | 32 (30–51) | 45 (42–70) | 160 (155–160) |
| t64x3 | A+B | 3 | 5.3 (5.0–5.5) | 765 (762–766) | 37 (13–155) | 0.001 (0.001–0.001) | 0.238 (0.191–0.238) | 12.3 (12.3–12.3) | 0.65 (0.55–0.65) | 49 (42–50) | 65 (56–66) | 234 (229–234) |
| t64x3 | A+B+C | 3 | 10.9 (6.6–11.7) | 761 (500–762) | 27 (12–2292) | 0.001 (0.001–0.008) | 0.259 (0.207–0.527) | 10.1 (10.1–10.3) | 0.68 (0.52–1.39) | 51 (39–69) | 68 (52–98) | 231 (185–234) |
| t64x4 | A+B | 3 | 7.3 (6.1–10.7) | 1017 (994–1018) | 65 (44–824) | 0.002 (0.002–0.004) | 0.215 (0.207–0.253) | 12.3 (12.2–12.3) | 0.59 (0.56–0.69) | 60 (57–68) | 78 (73–85) | 306 (290–309) |
| t64x4 | A+B+C | 3 | 6.3 (6.3–9.3) | 1018 (968–1019) | 80 (28–1999) | 0.002 (0.002–0.006) | 0.254 (0.222–0.254) | 10.0 (9.9–10.0) | 0.61 (0.54–0.61) | 59 (55–62) | 74 (71–78) | 304 (279–306) |

- **C cuts statements and round trips, not CPU, on this host.** Statements per request fell 18 % at every step (12.3 to 10.0–10.1; a context read in a five-member room, 35 to 26). The context read's median latency fell in five of the six comparisons outside the outlier below (x2: 6.3–6.5 ms to 5.7–5.8 ms; x4: 7.7–11.2 to 6.8–8.1). PostgreSQL and pilot CPU per request did not move beyond the noise (median changes between −4 and +6 %, the rounds disagreeing in sign), and execution per request rose 7–17 %, probably because both whole-room reads scan `collab_participants` (its only room index is partial on `state NOT IN ('finished', 'left')`, which `state <> 'left'` does not imply), costing about what the nine indexed lookups they replace cost. A first version passed the member ids as an array; PostgreSQL then planned it on nearly every call (39,464 plans in 46,089 calls), so it was replaced by a join on the same predicate before these runs. The third pair's x3 window is an outlier: host load 10–12, and A+B+C's pilot at 98 % CPU while serving 500 requests per second, about twice its usual cost per request.

**First bottleneck now: the pilot process.** Two more runs of A+B+C at x4, x6 and x8 (same method, 20 s plus 60 s per step, host load 4.3–6.2): at x4 it served 1,012–1,022 requests per second, all of the offered load, with context p95 52–79 ms, the pilot at 69–70 % of its CPU and PostgreSQL at 53 %. At x6 (about 1,530 offered) it saturated: 1,193–1,388 served, the pilot at 99.5–99.8 % of its one CPU, PostgreSQL at 74–76 %, context p95 1.4–1.5 s and about 900 requests waiting for a pool connection, because the saturated event loop holds each connection longer. x8 served no more (1,138–1,216). So on this laptop shape the knee moved from about 560 requests per second (`uat`, PostgreSQL at its limit) to between 1,020 and about 1,300 (the pilot at its limit, PostgreSQL with a quarter of its CPU left): about 1,300–1,600 sessions at the modelled cadence instead of 700, with the same caveats as the ladder above. Overload still failed nothing: no server error, and every admitted save reached every room member after the drain in all runs.

**What would come next.** (1) Profile the pilot at x6 (`COCURRENT_CAPACITY_CPU_PROFILE=1` in the rehearsal) before changing it; every context read validates, renders and hashes its whole delivery. (2) The context read still repeats reads in its 26 statements: the approved specification row twice, the reader's intent twice, membership, project and specification revision as three single-row reads, the designated lead twice; merging those touches `collab/delivery.ts` and `pilot/project-routes.ts`. (3) An index on `collab_participants (room_id) WHERE state <> 'left'` (a migration), so the whole-room reads stop scanning participants as rooms accumulate history. (4) `requireBrowserUser` still writes `pilot_sessions.last_seen_at` on every dashboard request (the live poll is every 15 s), the same per-read WAL flush B removed for devices. (5) The target-host run R18 still needs: a real disk's commit costs 0.5–2 ms against Docker Desktop's 0.1 ms, so B should gain more there.

Raw output is not committed; it is kept with the CC-035 report (per run: `result.json`, the whole-load `pg_stat_statements` in `statements.json`, `hostload.txt`, `containers.jsonl`, each backend's memory and `manifest.txt` with the image digest and the start and end load).

## Companions coming back together (CC-019)

Measured 2026-12-24 by `apps/server/test/collab-return.integration.ts` on one Apple silicon laptop: 50 real companions in 5 rooms, the server unreachable for 60 s while each of them saved, PostgreSQL 17 local, server and all companions in ONE process (97% busy on its one thread during the return, so these times are pessimistic).

| | four runs |
| --- | --- |
| every head known | 3.9 to 4.7 s |
| every save admitted | 4.3 to 4.9 s, none lost |
| slowest heartbeat of a returning companion | 2.7 to 3.6 s |
| database connections | 16 (pool of 10 and one owner per room) |
| error answers | 0 |
| a room that never lost the server: save admitted | 3.3 to 4.8 s |
| the same room: slowest heartbeat | 0.7 to 1.4 s |

The suite runs 12 companions and a 4 s outage (every save admitted in about 2 s). The larger run: `COCURRENT_RETURN_PARTICIPANTS=50 COCURRENT_RETURN_OUTAGE_S=60`.

## A very large project on the laptop (CC-019)

One capture is synchronous, so the companion sends no heartbeat while it runs. Measured 2026-12-24 on the same laptop, 50,000 tracked files (about 1.7 KB each), nothing changed: 6.2 to 6.4 s for the first capture, 2.3 to 2.6 s for each later one. The companion now keeps the digests of baseline blobs it has read (an object id names its content), which brings later captures to 1.7 to 1.8 s. Every working file is still opened and read every time: size and time are not trusted. What is left, if it matters: run the capture in a worker thread.
