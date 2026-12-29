# Requirements traceability

Living record for ticket CC-041. Updated 2026-12-25 from `git log --first-parent origin/uat` (at `52d98eb`), the pull requests merged into `uat` (#10 to #68) and their descriptions. Status vocabulary: IMPLEMENTED → READY_FOR_REVIEW → VERIFIED_FOR_CANDIDATE → ACCEPTED_FOR_RELEASE → DEPLOYED. A draft pull request is READY_FOR_REVIEW at most. **No requirement is verified on a release candidate yet**: the pull requests below are merged into `uat`, but no candidate has been assembled, so no status here goes above READY_FOR_REVIEW. CC-018, CC-019, CC-021 and CC-024 are complete on `uat`.

## Tickets → pull requests

| Ticket | Pull request | Status | Evidence | Open items |
|---|---|---|---|---|
| CC-001 Release source | #10 | READY_FOR_REVIEW | Source record in `docs/ENVIRONMENTS.md` | — |
| CC-002 Customer validation | — | NOT_STARTED | — | Needs people: five interviews, three observed sessions |
| CC-003 Clean-clone gates, CI | #15 | READY_FOR_REVIEW | Clean Linux clone red → green; CI green on GitHub | — |
| CC-004 Credential exclusion | #13 | READY_FOR_REVIEW | No-read instrumentation, admission/checkpoint refusals, integration 473. Content check for listed provider credentials added by #37, #45 | Not a general secret detector (`docs/SECURITY.md`) |
| CC-005 Production verification | #24 | READY_FOR_REVIEW | Shipped entry point e2e: fail, pass, stale, incomplete | Check approval and room pins are product routes (CC-012), used by the shipped-entry e2e; no CI runs that e2e |
| CC-006 Static + runner isolation | #12 | READY_FOR_REVIEW | 10 static tests, 4 container probes | Hard links inside web root |
| CC-007 Honest doctor | #14 | READY_FOR_REVIEW | 8 tests red → green | Operator qualification of client versions |
| CC-008 Input contracts | #16 | READY_FOR_REVIEW | MCP + HTTP refusal with unchanged table hash | Demo MCP server |
| CC-009 Access boundaries | #18 | READY_FOR_REVIEW | 154-test matrix, sensitivity checks. D1 (re-adding a member revived old devices) is fixed and tested in `access-boundaries.integration.ts` | — |
| CC-010 Verdict lifecycle | #19 | READY_FOR_REVIEW | VV-09/10/11/13/17/19/24, mutation-checked | — |
| CC-011 Dashboard refresh | #31 | READY_FOR_REVIEW | Live pages re-read; an old verdict shows as not current | #31 records a late dialog result and a dropped palette search (not re-checked here) |
| CC-013 Staging topology | #32, #40 | READY_FOR_REVIEW | Local rehearsal behind Caddy TLS (`docs/STAGING.md`) | Nothing is provisioned (hosting, region and budget are owner decisions); real Linux host |
| CC-014 Release artifacts | #26, #48 | READY_FOR_REVIEW | Manifest, upgrade and image-level fallback rehearsal, digest-pinned images | No image registry chosen; rehearsal on a real Linux host and on amd64 |
| CC-015 Backup and restore | #39, #43, #65 | READY_FOR_REVIEW | `infra/backup-rehearsal.sh` on the staging topology; a restore never gives back a removed role | No schedule or off-host destination; real Linux host |
| CC-016 Failure detection | #36 | READY_FOR_REVIEW | Request logs, readiness, metrics, alert rules with tests, probe | No scraper, dashboard or pager; no alert fired and acknowledged |
| CC-018/019 Races, recovery | #21, #66 | READY_FOR_REVIEW | Deterministic lock schedules; heartbeat race fixed; join grace (D10); companions coming back after an outage | A capture blocks the companion's one thread |
| CC-021 Retention, audit, data | #20, #53, #55, #56, #60, #61, #63, #65 | READY_FOR_REVIEW | Inventory with drift test; credential refusal in written text; export, expiry, deletion with 30-day undo; append-only audit | Owner decisions listed in `docs/DATA-INVENTORY.md` (retention periods, log age, output redaction, off-host backup) |
| CC-023 Capacity | #41 | READY_FOR_REVIEW | Laptop baseline and rerunnable harness (`docs/CAPACITY.md`) | Target-host run; owner decision on targets |
| CC-024 Abuse matrix | #23, #67, and the follow-up that carries this update | READY_FOR_REVIEW | Matrix with positive controls (docs/SECURITY.md); cap on large requests and room-lock turns; a sweep of every registered route; fixed: 500s under one member's load, a pass for a check that never ran, a capture block lost in a busy room. Candidate `process.exit(0)` recording a pass was fixed in #23 (`ad4ecff`), now held by `trusted-check.test.ts` | CR-06 limited by the storage limits (CC-027, first slice; written text has no per-company limit); no general request rate limit; members keeping eight turns busy in slow rooms can delay others' room work (not requests that take no room lock) |
| CC-025 and CC-027, first slice: storage limits | the pull request that carries this update | READY_FOR_REVIEW | A limit on stored bytes per company and a floor on free disk, 507 and nothing written over either, saves resent without a file change, shown to admins and the operator, two gauges and an alert (docs/SECURITY.md "Storage limits") | Written text (drafts, threads, shares) has no per-company limit (the disk floor stops it); no run quota or fair sharing between companies; no paid tiers |
| CC-031 Accessibility, narrow views | #68 | READY_FOR_REVIEW | Browser review with repairs and regression tests (`docs/ACCESSIBILITY.md`) | No screen reader was run; other open items are in `docs/ACCESSIBILITY.md` |
| CC-035 Measured bottleneck | #46, #47, #51 | READY_FOR_REVIEW | Named statements, before and after in `docs/CAPACITY.md` | Measured on a laptop from CC-023; no partner workload yet (CC-033) |
| CC-036 Customer guide | #22 | READY_FOR_REVIEW | Commands checked against source | The guide is a draft; independent user validation (CC-020/033) |
| CC-039 Supply chain | #17, and the update of 2026-12-26 | READY_FOR_REVIEW | Audit, licenses, SBOM script; advisories cleared in both lockfiles (pnpm workspace and `website/`); a unit test fails on an expired exception | Neither audit runs in CI; SBOM and release manifest do not cover `website/`; license and notices file are owner decisions |
| CC-041 Traceability | #27 | READY_FOR_REVIEW | This file | Kept current at every merge |
| Review gap G09 docs | #25 | READY_FOR_REVIEW | Six stale statements corrected | `/devices/pair` link (code) |

Not started (no pull request merged into `uat`): CC-017, CC-020, CC-022, CC-026, CC-028–030, CC-032–034, CC-037–038, CC-040, CC-042–052 (hosting, spend, people or later milestones). CC-012 is under way: the runner, check approval and room pins are in; the two-client acceptance is not run.

Merged without a ticket number: live conflict engine (#11, #28), device hygiene (#29), capture-blocked signal (#42), companion and connector fixes (#52, #57, #62) and smaller corrections (#30, #33, #35, #38, #44, #49, #50, #54, #58, #59).

## Requirements → evidence

| Req | Work with evidence (PRs) | Still required before it can pass |
|---|---|---|
| R01 Install and pair | #15, #14, #22 | Native client qualification (CC-017), five independent setups (CC-020) |
| R02 Authorisation everywhere | #18, #24, #67 | Security review (CC-030) |
| R03 Lead-only approval | #16, #18 | Real lead approval through the dashboard (CC-012) |
| R04 Approved context before coding | #16, #38 | Native delivery proof (CC-012, CC-017) |
| R05 Atomic scope conflicts | #19, #21 | Beta defect repair (CC-034) |
| R06 Saved-file capture | #13, #23, #37, #42, #45, #52 | Real watcher fixtures on partner repositories |
| R07 Verification in production path | #24; CC-012: any safely shaped check on a project of up to 50,000 files and 1 GiB, with a starting harness, not only the demo check; the approver approves it and a room gets its check and starting commit in the dashboard | A command that builds the check file for an operator; a provisioned staging environment (CC-013); D07: the packaged product runs checks, rehearsed locally end to end |
| R08 Verdict binding | #19, #24, #42 | Load on the target host (CC-023) |
| R09 Isolation | #12, #13, #23; CC-012 runner: the same container for any check, abuse cases against the starting harness | D07: checks run in a service without network or database, the web server without Docker; `kernel.yama.ptrace_scope` 1 and a dedicated host for that service; candidate code loaded into the judging process can still change that verdict |
| R10 Replay and failure | #19, #21, #66 | Game day (CC-037) |
| R11 Handoff and departure | #19, #21, #66 | Closed: D10 decided |
| R12 Truthful states | #24 (room view fix), #31 (dashboard refresh), #42, #68 | Onboarding and status paths (CC-022); screen reader check |
| R13 Client qualification | #14 | Operator runs per exact version (CC-017) |
| R14 Repeatable builds | #15, #26, #48, #17 | Immutable image in a registry; provenance |
| R15 Upgrade recovery | #26, #48, #39, #43 | Restore rehearsed on a real host; backup schedule |
| R16 Detect failures | #24 (`/readyz`), #36 (metrics, alert rules) | Scraping and an acknowledged alert on staging (CC-013) |
| R17 Data boundaries | #13, #20, #23, #53, #56, #60, #61, #63 | Retention decisions (`docs/DATA-INVENTORY.md`) |
| R18 Capacity | Laptop baseline and rerunnable harness (#41), named statements (#46) | Target-host run of the same command; owner decision on targets or reduced limits |
| R19 Accessibility | #68 | Screen reader, real phone and Windows High Contrast checks by a person (`docs/ACCESSIBILITY.md`) |
| R20 Paid limits | storage limit per company and disk floor (docs/SECURITY.md "Storage limits"); no paid tiers | CC-025 and CC-027 first slice; CC-026, 028, 029 (conditional) |
| R21 Customer can self-serve | #22, #25 | User validation (CC-020, CC-033) |
| R22 Traceability | this file | Kept current at every merge |
