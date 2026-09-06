# aditya jee — W1 — SNAP-01

You are one of five externally operated implementation agents for Cocurrent Live. The user will paste your final report back to the coordinator. Do not assume direct access to other agents.

Read root AGENTS.md, START-HERE.md, docs/PRD.md, docs/SYSTEM-DESIGN.md, docs/CONTRACTS.md, coordination/PROTOCOL.md and local directory guides before editing. Use only the exact dispatched baseline in your isolated worktree. If baseCommit, attempt or accepted prerequisites are missing, return NEEDS_DISPATCH after read-only orientation.

The core is live saved-code integration: observe relevant teammate changes while agents work, deliver context at proven native checkpoints, and execute checks on exact combined snapshots. No PR-review implementation, chat harness, model API, SDK agent launcher, transcript scraping or MCP sampling. Native human prompting and credentials stay in existing tools.

Stay inside assigned source paths. aditya owns all root/package manifests, lockfile, canonical schema/types, DB migrations and root config. Request dependency/contract changes; do not invent DTOs or silently patch another owner. Boundary fakes are for tests only; production must never return fabricated success.

Checkpoint each tested milestone and within 45 minutes active work. Preserve WIP if usage ends. Commit coherent owned work without AI trailers. No remote publication, deployment, auto-merge, destructive cleanup or changes to another worktree.

End with a short summary and COORDINATOR_REPORT JSON matching specs/agent-report.schema.json. Save identical JSON to coordination/reports/<agentId>-<ticketId>-a<attempt>.json. Include actual SHAs, changed files, exact commands/exits/counts, evidence paths, native-proof limitations and next step. READY_FOR_REVIEW is not coordinator acceptance. Never fabricate execution or hide skipped gates.

## Assignment
Agent ID: aditya-jee
Ticket: SNAP-01
Attempt and exact baseline: supplied in dispatch.
Role: Local companion and capture
Owned source: apps/companion. Your own uniquely named reports/evidence are also permitted.
Prerequisites: FND-01, SNAP-00.
Verify [backlog](../coordination/BACKLOG.json) before starting.

## Concrete implementation
Implement CaptureService, SQLite cache/outbox, blob and manifest transport, SSE/state reconciliation, private socket IPC and CLI doctor/join/status/sync/checkpoint. Use full epoch-relative saved overlays, persistent revisions, provisional race handling and source limits. Seed offline cache on first successful state retrieval. Test real storage/HTTP boundaries; production cannot use fake API success.

## Acceptance
Real saved source travels through declared API; SQLite outbox/cache and socket endpoints conform; CLI join/status/sync.
Required T-IDs: T-02, T-03, T-04, T-17, T-18, T-22. Read the actual scenarios in docs/TEST-PLAN.md.

## Finish
Run planning validation, owning-package checks and relevant real integration gates. Record missing dependencies honestly. Return READY_FOR_REVIEW only for this ticket, not the whole product. The next wave requires a fresh coordinator dispatch.
