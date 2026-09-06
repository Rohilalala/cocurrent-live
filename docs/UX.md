# Product interaction specification

## Main screen
A project has a header with goal, epoch/base, connection state and last synchronization time. The center lists active tasks, human owner, provider, recent affected areas and latest saved revision. A side panel lists relevant issues. The bottom shows the selected group's current candidate and exact checked revisions.
Do not lead with a chat box or PR list. Primary actions: join task, inspect change, request/approve shared decision, select integration group, view evidence.

## Status vocabulary
- Live: fresh contact and current synchronization.
- Changing: writes ongoing, stable capture pending.
- Offline: last contact older than 30 seconds.
- Unknown: no trustworthy snapshot or coverage.
- Interface changed: observed saved change; approval separate.
- Decision needed: a human choice blocks shared direction.
- Checks running: a named candidate is executing.
- Checks passed: required checks passed on the displayed candidate.
- Stale result: newer desired snapshots exist.
- Unsupported: native capability or source type not handled.

Never label “context emitted” as “agent complied.” Never label advisory overlap as a reproduced conflict. Differentiate code failure from runner infrastructure failure.

## Issue detail
Show involved tasks, source snapshot IDs, paths, approved contract revision, observed change, evidence/check name and scope. A decision contains proposer, exact before/after revision, rationale and affected consumers. Lead approves with expected revision; concurrent update returns a recoverable conflict requiring refresh.
No whole transcript feed. Source excerpt is bounded and requested only when useful.

## Event and reconnect experience
Read state plus cursor, subscribe from cursor, apply invalidation then refetch. Batch rapid updates <=100 ms. On reconnect visibly mark freshness until state catches up. Do not momentarily show old green status as current while reconnecting.
A newer provisional snapshot changes group coverage to incomplete even if latest stable candidate remains green. Display both facts.

## Accessibility
Keyboard navigation to tasks/issues; visible focus; live region for summarized meaningful failures rather than every file save. State includes text and icon, never color alone. Reduced motion honored. Empty, loading, error, offline, unsupported and reconnect states are designed and tested.

## Pilot acceptance
A user can identify which task is affected and why in one screen, open exact evidence, and distinguish verified failure from pending decision without knowing implementation internals.
Candidate IDs, source revisions and timestamps belong in an expandable evidence area with an accessible compact summary.
