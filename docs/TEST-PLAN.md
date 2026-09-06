# Verification and release gates

## Evidence rules
Tests must name requirement IDs and assert externally meaningful behavior. Unit tests have no network. Integration tests may use explicit local services only. Native provider tests are manual/interactive and spend the user's ordinary allowance; do not launch hidden inference.
Test reports list exact command, cwd, exit, passed/failed/skipped counts, duration and evidence path. Zero discovered tests is failure. Screenshots supplement behavior assertions. Do not claim 100% correctness from coverage percentage.

## Acceptance matrix
| Test ID | Requirement | Scenario and required result | Primary owner |
|---|---|---|---|
| T-01 | PRD-01 | Two sessions bind distinct tasks/workspaces and owner identity cannot be forged | aditya |
| T-02 | PRD-02 | Saved edits/new files/deletions reconstruct exact tree; participant index/refs unchanged | aditya-jee |
| T-03 | PRD-02 | Descendant commit plus dirty changes both appear; incompatible epoch is rejected | aditya-jee |
| T-04 | PRD-02 | File changes during scan produce retry/provisional state, never false stable capture | aditya-jee |
| T-05 | PRD-03 | Changed declared contract alerts subscribed task; unrelated task receives no alert | priyanshu |
| T-06 | PRD-03 | Removed import/export still routes via old graph or explicit subscription | priyanshu |
| T-07 | PRD-04 | Saved edit appears in dashboard while both sessions are active and no commit/PR occurs | aayush |
| T-08 | PRD-05 | Real Claude interactive session consumes synthetic live context at supported checkpoint | satyam |
| T-09 | PRD-05 | Real Codex interactive session consumes synthetic live context at supported checkpoint | satyam |
| T-10 | PRD-05 | Canned serialization, recursion exclusion, timeout, unknown tool and compaction replay | satyam |
| T-11 | PRD-06 | Disjoint snapshots assemble without mutating participants and execute actual checks | priyanshu |
| T-12 | PRD-06 | Same-line conflict reports merge_conflict without invented resolution | priyanshu |
| T-13 | PRD-06 | Baseline and individuals pass; combined code fails with interaction evidence | priyanshu |
| T-14 | PRD-07 | Old passing completion arrives after new snapshot; current stays pending/failing | aditya |
| T-15 | PRD-07 | Offline or newer provisional member prevents unqualified current pass | aayush |
| T-16 | PRD-08 | Repeated identical request is safe; same key/different body returns conflict | aditya |
| T-17 | PRD-08 | SSE disconnect/replay, duplicate event and expired cursor reconcile exact state | aditya-jee |
| T-18 | PRD-08 | Crash after local durable capture resumes the same operation | aditya-jee |
| T-19 | PRD-09 | Member cannot approve; concurrent lead approvals CAS correctly | aditya |
| T-20 | PRD-10 | Production dependency/source scan has no model calls, SDK harness or sampling | satyam |
| T-21 | PRD-11 | Cross-project source and session access denied including known blob hashes | aditya |
| T-22 | PRD-11 | Path/symlink/size/hash/control-character attacks rejected | aditya-jee |
| T-23 | PRD-11 | Runner cannot access host credentials/network/socket; timeout kills job | priyanshu |
| T-24 | PRD-11 | Forged/expired lease completion rejected and restart retries safely | aditya |
| T-25 | PRD-12 | No auto-merge, user tree overwrite or hidden provider launch | all |
| T-26 | PRD-14 | Keyboard, focus, text statuses, empty/error/offline/reconnect states pass | aayush |
| T-27 | PRD-04 | 30 warm save-to-UI samples, p95 <=3 seconds including debounce | aayush |
| T-28 | PRD-05 | 100 local preflight samples, p95 <=100 ms; hard timeout <=250 ms | satyam |
| T-29 | PRD-06 | 30 warm candidates, assembly p95 <=5 sec, focused checks p95 <=30 sec | priyanshu |
| T-30 | PRD-06 | Profile/toolchain/lockfile changes invalidate cache and broaden checks | priyanshu |

## Gates
G0 — Planning integrity: documents and fixtures validate; no product claim.
G1 — Feasibility: FND-01, SNAP-00, CAP-01, RUN-00, UX-00 accepted. If native proof is missing, no full implementation assumption may depend on it.
G2 — Real vertical slice: two real companions -> backend -> dashboard -> native checkpoint -> runner -> current result. No production-path mocks.
G3 — Recovery/security: T-14 to T-25 pass. An unresolved stale-green or source escape bug blocks release.
G4 — Pilot acceptance: all P0 requirements and relevant UI/performance tests evidenced; limitations and measured timings recorded. User approves any provider/scope reduction.

## Unit / integration split
Unit: canonical hashes, routing, schema boundaries, state reducers, provider serializers, context bounds.
Integration: real Git capture/assembly, real Postgres transactions, SQLite recovery, local HTTP/SSE, real containers.
E2E: actual service/companion/UI/runner composition with synthetic fixture.
Native: separate manual sessions in actual Claude Code/Codex, never replaced by JSON fixture tests.

## Failure discipline
Record the first failure. Retry only with a hypothesis (environment, race, fix). If a test flakes, preserve initial failure and investigation; do not repeatedly rerun until green and omit history.
All mutable resources use isolated per-test IDs/directories/databases. Do not share one worktree's test DB with another.
No external internet in normal tests. Setup downloads dependencies explicitly before tests.

## Release evidence
evidence/release-report.md must list implementation SHA, runtime/image versions, each T-ID status, exact evidence path, skipped tests, known limitations, unsupported provider surfaces, performance sample counts and a screenshot showing exact candidate versions. Until created, release is NOT_VERIFIED.
