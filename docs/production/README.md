# Production delivery plan

This proposal defines a bounded, operated Cocurrent release over thirteen weeks, from 4 October 2026 through 2 January 2027, with final acceptance on 3 January. It is a delivery plan, not a statement that the product is production ready.

## Product outcome

A team uses approved shared context in its native coding sessions, captures saved source safely, verifies the exact combined candidate in isolated execution, and receives truthful current, failed, stale, incomplete and offline states. Handoff and reconnection preserve required contributions. Installation, support, recovery and release maintenance are part of the product.

The proposed first production cohort is two to five invited companies, each with an isolated company deployment, database and storage boundary. Begin with one active TypeScript project and up to five concurrent sessions per company, subject to target-host qualification. Both Claude Code and Codex CLI require exact-version qualification on the supported macOS/Linux environments. Public signup, shared multi-tenant hosting, Windows clients, native mobile applications and model-powered features require separate scope and evidence.

## Source baseline and integration

The plan was checked against collaboration commit `990d3dc49d9f131e113b3e39ac58788eb6d54a30` in [PR #7](https://github.com/Rohilalala/cocurrent-live/pull/7) and dashboard commit `94ae48682350106d7cf709cbd6e27cfe5e0fdf85` in [PR #8](https://github.com/Rohilalala/cocurrent-live/pull/8). PR #8 is stacked on PR #7. These source revisions are review inputs; acceptance must be rerun against the final integrated release candidate. Neither PR is approved or merged by this plan.

The packaged server needs explicit production verification and membership-policy wiring. A healthy container or dashboard does not establish the central workflow. Native-client delivery, clean-clone tests, source protection, fresh UI state, aggregate storage limits and recovery remain release qualification work.

## Delivery documents

- [Schedule and engineering process](DELIVERY-PLAN.md)
- [Requirements and release gates](RELEASE-GATES.md)
- [Importable 52-ticket backlog](BACKLOG.csv)

The team has two engineers at 40 hours each per week: 1,040 gross person-hours. Allocate 728 to planned tickets, 104 to coordination and product overhead, and 208 to reserve, defects and support. Every weekly window contains 56 planned hours. Estimates are initial budgets and must be recalibrated from actual work.

## Decision and change control

Before implementation commitments, the product lead accepts the release scope, integration candidate, membership/approval semantics, production execution boundary, hosting budget, customer data policy and support limits. Every added feature names displaced work or approved reserve. Correctness, authorization, source isolation and recoverability cannot be traded away to hold the date.

All planned tickets need a requirement, owner, reviewer, acceptance evidence and exact source/artifact identity. A historical result, skipped test group or fixture-only demonstration cannot close a production gate. Keep product acceptance distinct from a document being written.

## Production practices

Use customer validation alongside small implementation increments, adapting [GitLab's development flow](https://handbook.gitlab.com/handbook/product-development/how-we-work/product-development-flow/) to the two-person team. Tailor architecture, capacity, failure and recovery gates to this product, following the approach in [Google's reliable-launch guidance](https://sre.google/sre-book/reliable-product-launches/). Evaluate delivery trends with the [DORA metrics](https://dora.dev/guides/dora-metrics/) alongside actual customer outcomes. These practices inform the proposal; they do not certify the implementation.
