# Requirements and production release gates

This checklist defines required evidence. It does not assert that the current product passes. Acceptance uses the exact integrated candidate and immutable artifact/configuration identities.

## Requirement IDs used by the backlog

| ID | Required behavior |
|---|---|
| R01 | Clean supported installation, pairing and actionable diagnostics |
| R02 | Server-enforced company/project/member/device authorization and revocation |
| R03 | Designated human lead approves the exact reviewed specification/profile |
| R04 | Current approved context arrives before work is allowed to begin |
| R05 | Rejected scope changes preserve existing effective ownership atomically |
| R06 | Saved adds/edits/deletes captured safely without private/control files or Git mutation |
| R07 | Production path verifies the exact combined candidate with a real isolated runner |
| R08 | Verdicts bind current source, participants, revisions, profile, image and attempt |
| R09 | Untrusted source cannot escape filesystem, credential, process or execution boundaries |
| R10 | Replay, pagination, gaps and crashes reconcile without false authority |
| R11 | Handoff and departure preserve required contributions and ownership rules |
| R12 | Current, failed, incomplete, stale, offline and untested states are understandable |
| R13 | Native-client support is proven for exact versions/platforms/workspace layouts |
| R14 | Configuration, builds, CI and release artifacts are repeatable and traceable |
| R15 | Upgrade failure and data loss scenarios have a measured recovery path |
| R16 | Operators detect, diagnose, contain and recover customer-impacting failures |
| R17 | Source, secrets, logs and audit data have tested access/retention/export boundaries |
| R18 | Target-host workload meets the published bounded capacity and responsiveness |
| R19 | Essential dashboard workflows are accessible where the dashboard is shipped |
| R20 | Paid entitlements and usage are server-enforced and financially reconciled |
| R21 | Independent users and both engineers can use the guides and support procedures |
| R22 | Every requirement traces through ticket, reviewed source, check and release |

## Gate evidence

| Gate | Required evidence |
|---|---|
| Source and scope | Reviewed integrated source, exact candidate, accepted support matrix and explicit limitations |
| Repeatable CI | Clean clone, pinned toolchain, frozen dependencies, portable tests, separate required DB/container jobs |
| Central workflow | Actual packaged product demonstrates approved context, two contributors, real failing/passing verification and stale/incomplete transitions |
| Authority | Wrong actor/company/project/revoked-device/stale-approval cases refuse; actual lead approval is distinct from fixture execution |
| Source protection | Credential/path/symlink controls, leak canaries, aggregate blob quota/rate limits and retention reference safety |
| Runner containment | Real-container mount/network/resource/secret isolation, timeout/kill cleanup and trustworthy check evidence |
| Correctness | Concurrent saves, late results, replay, handoff/absence races and visible UI freshness |
| Native clients | Operator-owned qualified sessions, discovered/trusted/active hooks and context delivery, including unsupported cases |
| Recovery | Empty install, previous-release migration, failure repair, consistent DB/blob restore and timed recovery |
| Operations | Readiness, graceful drain, actionable alerts, redacted logs, queue/disk/freshness visibility and incident drill |
| Capacity | Target hardware cold/warm/overload tests, errors and queue behavior, measured cost and explicit caps |
| Accessibility | Keyboard, screen reader, focus, error/status announcements, contrast, zoom/reflow and supported-browser checks |
| Customer handoff | Independent setup and two-engineer support/recovery drills with accurate public guides |
| Business/data | Actual provider eligibility, customer terms/contact, retention/export/deletion, vendor and license obligations |
| Paid scope | Idempotent signed billing events, out-of-order reconciliation, quota races, cancellation/grace/refund/export and supported payment path |
| Release | Immutable artifact, reviewed config/schema delta, staged rollout, rollback/forward repair and named go/no-go |

Gate states are Not run, Blocked, Failed, Passed, or Not applicable with an accepted scope rationale. Each record includes source/artifact/config/database identity, environment, timestamp, command or human procedure, result, evidence link and reviewer. Skips, historical passes and mock-only checks cannot substitute for required current proof.

## Proposed service objectives

Start from the bounded pilot targets and measure them on the intended hardware: context p95 ≤1 second, lightweight feedback p95 ≤3 seconds after a stable observed save, idle-runner queue delay ≤5 seconds and a small approved verification profile ≤60 seconds. Record end-to-end user-observed delay separately from server-only latency. These values are proposed qualification targets, not guarantees.

Propose 99.5% availability over a 30-day month for the supported core journey, giving a 216-minute error budget. Initially propose recovery point ≤24 hours and recovery time ≤4 hours, with encrypted daily backups and tested restoration. Define the exact probe, maintenance treatment and supported hours before any customer commitment. Stronger promises require measured capability and staffing.

## Go/no-go and rollout

No known unresolved critical/high-risk source escape, authorization/approval bypass, data-loss or false-current-verdict issue may be waived by a general risk statement. Other residual risks need a named owner, explicit customer effect and accepted scope limit.

Build from a clean source export and inspect the image/context for excluded local material. Rehearse migration and recovery with representative disposable data. After actual deployment authorization, promote the reviewed digest to one consenting company, verify the core journey, observe health for the agreed period and expand only when healthy. Keep the previous compatible artifact and a tested rollback or forward-repair procedure.

Final acceptance demonstrates two real supported clients through approved context, compatible work, a deliberate integration failure, repair, an exact pass, subsequent stale invalidation, disconnection/recovery, handoff and revocation. It also requires independent operational recovery and real customer-use evidence. If the paid path is deferred, label the release accordingly.
