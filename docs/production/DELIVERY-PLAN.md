# Delivery schedule and working process

See [the scope and source baseline](README.md) and [release gates](RELEASE-GATES.md). Full ticket acceptance, dependencies, requirements and initial owner allocations are in [BACKLOG.csv](BACKLOG.csv). All tickets start Planned.

## Capacity

Two engineers at 40 hours each give 80 gross hours per week. Schedule 56 ticket hours, allow 8 hours for joint planning/customer coordination, and retain 16 hours for uncertainty and support. Across thirteen weeks this gives 728 scheduled hours, 104 overhead and 208 reserve. Ticket budgets already include their own review, tests and documentation. Pairing consumes two person-hours per elapsed hour. Adjust for actual leave and other commitments before weekly selection.

| Week | Planning window | Outcome | Tickets | Planned hours |
|---|---|---|---|---:|
| 1 | Oct 4–10 | Source reconciliation, customer scope, portable CI and capture protection | CC-001–004 | 56 |
| 2 | Oct 11–17 | Production verification, execution isolation, honest installation diagnostics and strict inputs | CC-005–008 | 56 |
| 3 | Oct 18–24 | Authorization, source freshness, dashboard integration and two-client acceptance | CC-009–012 | 56 |
| 4 | Oct 25–31 | Staging, release packaging, measured restore and actionable monitoring | CC-013–016 | 56 |
| 5 | Nov 1–7 | Exact native-client matrix, lifecycle races, recovery and independent onboarding | CC-017–020 | 56 |
| 6 | Nov 8–14 | Retention, user defects, capacity and source-execution security | CC-021–024 | 56 |
| 7 | Nov 15–21 | Conditional paid-tier entitlements, billing sandbox, usage ledger and cancellation | CC-025–028 | 56 |
| 8 | Nov 22–28 | Reconciliation, independent security/accessibility review and beta support | CC-029–032 | 56 |
| 9 | Nov 29–Dec 5 | Consenting partner use, corrective work, measured performance and customer guides | CC-033–036 | 56 |
| 10 | Dec 6–12 | Recovery game day, overload/cost envelope, supply chain and customer obligations | CC-037–040 | 56 |
| 11 | Dec 13–19 | Complete traceability, release/rollback rehearsal, support drill and blocker closure | CC-041–044 | 56 |
| 12 | Dec 20–26 | Authorized controlled production release and customer lifecycle verification | CC-045–048 | 56 |
| 13 | Dec 27–Jan 2 | Stabilization, value measurement, maintenance backlog and final acceptance preparation | CC-049–052 | 56 |

Final acceptance is 3 January 2027. The windows are calendar planning units, not mandatory weekend working days.

## Critical path and exit gates

Source/scope → production runner and membership → native acceptance and isolation → deploy/restore/observe → independent onboarding and capacity → beta user evidence → recovery/release rehearsal → controlled production → stable acceptance.

Week 2 must demonstrate the shipping package with an actual isolated verification worker. Week 4 requires a recovered database/blob set and a tested alert. Week 8 requires the core trust gates before design-partner expansion. Week 11 requires a release candidate with current acceptance evidence and recoverability. Week 12 deployment needs the release owner's actual authorization.

If the central workflow is unqualified, use reserve to repair it and defer optional work. Paid billing is conditional; a clearly labelled free beta may be accepted if the payment path is unavailable. Public signup, additional platforms and optional model experiments are outside the committed core. Never cut authorization, source isolation, freshness honesty, native proof or recovery to preserve the date.

## Conditional commercial dependencies

The backlog lists the paid-scope baseline. An explicit lead-approved free-beta decision can replace payment-specific dependency evidence for CC-030→CC-029, CC-038→CC-029, CC-040→CC-028 and CC-052→CC-046. Security review still needs abuse/resource protections; capacity review still needs measured usage and enforced cost caps; customer obligations still need retention/export and account-exit policies; final acceptance still needs all core release evidence and truthful free access/support terms. Server authorization, atomic usage accounting and runaway-cost protection remain mandatory.

Record each conditional edge, its replacement evidence and reviewer before dependent work is accepted. Mark original payment work Deferred, not Done. Reassigning its hours requires an updated backlog/capacity decision; deferral creates no extra capacity. The initial 52-ticket, 728-hour baseline remains unchanged until that revision.

## Working process

Use weekly iterative increments and a small explicit board: Discovery, Ready, In progress, Review, Verification, Done and Blocked. Limit implementation work in progress to one item per engineer. The author does not independently approve changes to authority or irreversible data. Hold a short weekly capacity/scope review, a midweek working demonstration and an end-of-week acceptance/retrospective.

A ready ticket has the user outcome, requirement IDs, source boundary, dependencies, estimate, security/data impact, reviewer and acceptance procedure. A done ticket has reviewed source, current relevant checks, tested failure behavior, updated contracts/docs and known deployment/recovery implications. Record unresolved gates instead of marking them complete from historical results.

Estimate uncertain slices with optimistic/likely/pessimistic effort and use `(O+4M+P)/6` as a planning aid, then calibrate against completed work. Do not treat initial hour budgets as promises. Review scope if more than half the reserve is consumed in two consecutive weeks.

## Customer and operational learning

Week 1 targets five interviews and three observed workflows. Week 5 tests setup with five independent users. Week 9 onboards two to five consenting companies and measures first and repeat joint verification, setup difficulty, useful findings, false alarms and support time. These are proposed experiments, not measured results.

Track source-to-deployment lead time, deployment frequency, failure/recovery and rework alongside severe escaped defects, flaky checks, restoration results, repeat usage and cost. Keep numerator, denominator, period and exclusions. A two-person team should publish realistic support hours rather than promise unstaffed continuous support.

Every change request states the problem, evidence, affected contracts/data/tests, effort, operational consequences and displaced work. The lead accepts, defers or rejects it. Preserve superseded decisions and update source, requirements, tests and schedule together.
