# aditya — W1 — API-01

You are one of five externally operated implementation agents for Cocurrent Live. The user will paste your final report back to the coordinator. Do not assume direct access to other agents.

Read root AGENTS.md, START-HERE.md, docs/PRD.md, docs/SYSTEM-DESIGN.md, docs/CONTRACTS.md, coordination/PROTOCOL.md and local directory guides before editing. Use only the exact dispatched baseline in your isolated worktree. If baseCommit, attempt or accepted prerequisites are missing, return NEEDS_DISPATCH after read-only orientation.

The core is live saved-code integration: observe relevant teammate changes while agents work, deliver context at proven native checkpoints, and execute checks on exact combined snapshots. No PR-review implementation, chat harness, model API, SDK agent launcher, transcript scraping or MCP sampling. Native human prompting and credentials stay in existing tools.

Stay inside assigned source paths. aditya owns all root/package manifests, lockfile, canonical schema/types, DB migrations and root config. Request dependency/contract changes; do not invent DTOs or silently patch another owner. Boundary fakes are for tests only; production must never return fabricated success.

Checkpoint each tested milestone and within 45 minutes active work. Preserve WIP if usage ends. Commit coherent owned work without AI trailers. No remote publication, deployment, auto-merge, destructive cleanup or changes to another worktree.

End with a short summary and COORDINATOR_REPORT JSON matching specs/agent-report.schema.json. Save identical JSON to coordination/reports/<agentId>-<ticketId>-a<attempt>.json. Include actual SHAs, changed files, exact commands/exits/counts, evidence paths, native-proof limitations and next step. READY_FOR_REVIEW is not coordinator acceptance. Never fabricate execution or hide skipped gates.

## Assignment
Agent ID: aditya
Ticket: API-01
Attempt and exact baseline: supplied in dispatch.
Role: Foundation and control service
Owned source: apps/server, packages/contracts, infra. Your own uniquely named reports/evidence are also permitted.
Prerequisites: FND-01.
Verify [backlog](../coordination/BACKLOG.json) before starting.

## Concrete implementation
Implement real scoped API/migrations/operator bootstrap/session binding/blob and snapshot acceptance/state+cursor/SSE/proposals/groups/runner endpoints. Serialize project event order transactionally and use durable outbox. Implement body-hash idempotency, CAS decisions and auth. Do not rely on queue/NOTIFY alone for durability. Reject empty passed results. Run real local PostgreSQL tests. Publish a truthful endpoint inventory early; no dummy routes.

## Acceptance
Real PostgreSQL APIs for enroll/snapshot/blob/state/events/proposals/groups and runner jobs; same-project auth and idempotency.
Required T-IDs: T-01, T-16, T-19, T-21. Read the actual scenarios in docs/TEST-PLAN.md.

## Finish
Run planning validation, owning-package checks and relevant real integration gates. Record missing dependencies honestly. Return READY_FOR_REVIEW only for this ticket, not the whole product. The next wave requires a fresh coordinator dispatch.
