# Requirements traceability

Living record for ticket CC-041. Updated 2026-10-06. Status vocabulary: IMPLEMENTED → READY_FOR_REVIEW → VERIFIED_FOR_CANDIDATE → ACCEPTED_FOR_RELEASE → DEPLOYED. A draft pull request is READY_FOR_REVIEW at most. **No requirement is verified on a release candidate yet**: nothing below is merged into `uat`, and no candidate has been assembled.

## Tickets → pull requests

| Ticket | Pull request | Status | Evidence in the PR | Open items |
|---|---|---|---|---|
| CC-001 Release source | #10 | READY_FOR_REVIEW | Source record in `docs/ENVIRONMENTS.md` | — |
| CC-002 Customer validation | — | NOT_STARTED | — | Needs people: five interviews, three observed sessions |
| CC-003 Clean-clone gates, CI | #15 | READY_FOR_REVIEW | Clean Linux clone red → green; CI green on GitHub | — |
| CC-004 Credential exclusion | #13 | READY_FOR_REVIEW | No-read instrumentation, admission/checkpoint refusals, integration 473 | Embedded secrets not detected (not claimed) |
| CC-005 Production verification | #24 | READY_FOR_REVIEW | Shipped entry point e2e: fail, pass, stale, incomplete | Room pins and profile approval have no operator route |
| CC-006 Static + runner isolation | #12 | READY_FOR_REVIEW | 10 static tests, 4 container probes | Hard links inside web root |
| CC-007 Honest doctor | #14 | READY_FOR_REVIEW | 8 tests red → green | Operator qualification of client versions |
| CC-008 Input contracts | #16 | READY_FOR_REVIEW | MCP + HTTP refusal with unchanged table hash | Demo MCP server |
| CC-009 Access boundaries | #18 | READY_FOR_REVIEW | 154-test matrix, sensitivity checks | **D1**: removed member's devices revive on re-add |
| CC-010 Verdict lifecycle | #19 | READY_FOR_REVIEW | VV-09/10/11/13/17/19/24, mutation-checked | — |
| CC-014 Release artifacts | #26 | READY_FOR_REVIEW | Manifest, upgrade rehearsal from `a31d8bb` | Rollback is forward repair; tag naming decision |
| CC-018/019 Races, recovery | #21 | READY_FOR_REVIEW | Deterministic lock schedules; heartbeat race fixed | D10 decided: the join counts until the first heartbeat (90 s), for release and display, never for a pass |
| CC-021 Data inventory | #20 | READY_FOR_REVIEW (inventory only) | 57 tables + stores; drift test | Retention/deletion/export need owner numbers |
| CC-024 Abuse matrix | #23, this change | READY_FOR_REVIEW | Matrix with positive controls (docs/SECURITY.md); cap on large requests and room-lock turns; a sweep of every registered route; fixed: 500s under one member's load, a pass for a check that never ran. Candidate `process.exit(0)` recording a pass was fixed in #23 (`ad4ecff`), now held by `trusted-check.test.ts` | CR-06 (CC-027); the new container rows run only in CI; members keeping eight turns busy in slow rooms can delay others' room work (not requests that take no room lock) |
| CC-036 Customer guide | #22 | READY_FOR_REVIEW (draft) | Commands checked against source | Independent user validation (CC-020/033) |
| CC-039 Supply chain | #17 | READY_FOR_REVIEW | Audit, licenses, SBOM script | Two dependency updates for the manifest owner |
| Review gap G09 docs | #25 | READY_FOR_REVIEW | Six stale statements corrected | `/devices/pair` link (code) |

Not started: CC-011–013, CC-015–017, CC-020, CC-022–023, CC-025–035, CC-037–038, CC-040, CC-042–052 (UI, hosting, spend, people or later milestones).

## Requirements → evidence

| Req | Work with evidence (PRs) | Still required before it can pass |
|---|---|---|
| R01 Install and pair | #15, #14, #22 | Native client qualification (CC-017), five independent setups (CC-020) |
| R02 Authorisation everywhere | #18, #24 | D1 decision; security review (CC-030) |
| R03 Lead-only approval | #16, #18 | Real lead approval through the dashboard (CC-012) |
| R04 Approved context before coding | #16 | Native delivery proof (CC-012, CC-017) |
| R05 Atomic scope conflicts | #19, #21 | Beta defect repair (CC-034) |
| R06 Saved-file capture | #13, #23 | Real watcher fixtures on partner repositories |
| R07 Verification in production path | #24 | Operator route for room pins; staging (CC-013) |
| R08 Verdict binding | #19, #24 | Load (CC-023) |
| R09 Isolation | #12, #13, #23 | Separate worker (D07) |
| R10 Replay and failure | #19, #21 | Game day (CC-037) |
| R11 Handoff and departure | #19, #21 | Closed: D10 decided |
| R12 Truthful states | #24 (room view fix) | Dashboard refresh CR-03 (CC-011) |
| R13 Client qualification | #14 | Operator runs per exact version (CC-017) |
| R14 Repeatable builds | #15, #26, #17 | Immutable image in a registry; provenance |
| R15 Upgrade recovery | #26 | Backup and restore (CC-015) |
| R16 Detect failures | #24 (`/readyz`) | Metrics, alerts (CC-016) |
| R17 Data boundaries | #13, #20, #23 | Retention decisions, deletion/export (CC-021 follow-up) |
| R18 Capacity | Laptop baseline and rerunnable harness (CC-023, docs/CAPACITY.md) | Target-host run of the same command; owner decision on targets or reduced limits |
| R19 Accessibility | — | CC-031 |
| R20 Paid limits | — | CC-025–029 (conditional) |
| R21 Customer can self-serve | #22, #25 | User validation (CC-020, CC-033) |
| R22 Traceability | this file | Kept current at every merge |
