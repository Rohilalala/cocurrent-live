# Data and transaction design

PostgreSQL is authoritative for shared state. SQLite is local cache/outbox. Source bytes live in project-scoped content-addressed storage; database rows contain hashes and metadata. Agent aditya implements migrations only after FND-01 fixes runtime types.

## Tables
| Table | Key / critical columns |
|---|---|
| projects | id PK, name, event_seq bigint, created_at |
| principals | id PK, project_id FK, label, role lead/member/runner, token_hash, revoked_at |
| epochs | id PK, project_id FK, base_sha, baseline_hash, source_policy_hash, state active/closed |
| tasks | id PK, project_id FK, owner_principal_id, title, goal, acceptance_text, state |
| sessions | id PK, project_id FK, epoch_id FK, task_id FK, owner_id, provider, workspace_binding_hash, latest_revision, freshness, last_seen |
| contracts | id PK, project_id FK, path, approved_revision |
| contract_revisions | (contract_id, revision) PK, project_id, status proposed/approved/rejected, blob_hash, proposer_id, approver_id nullable |
| subscriptions | (task_id, contract_id) PK, project_id |
| snapshots | id PK, (session_id, revision) UNIQUE, project_id, epoch_id, manifest_hash, stability, accepted_at |
| snapshot_entries | (snapshot_id, path) PK, project_id, action, blob_hash nullable, size nullable, executable nullable |
| blobs | (project_id, hash) PK, size, storage_key, ready |
| groups | id PK, project_id, epoch_id, revision, desired_candidate_key |
| group_sessions | (group_id, session_id) PK, project_id |
| candidates | id PK, project_id, group_id, group_revision, candidate_key, input JSONB, state |
| attempts | id PK, candidate_id, project_id, lease_token_hash, lease_expires_at, result JSONB |
| issues | id PK, project_id, issue_key UNIQUE within project, revision, kind, state, source refs, affected task IDs |
| project_events | (project_id, seq) PK, type, payload JSONB, created_at |
| outbox | id PK, project_id, event_seq, operation_type, payload, published_at |
| idempotency | (principal_id, key) PK, request_hash, response_status, response JSONB |
| deliveries | (session_id, issue_id, issue_revision) PK, project_id, emitted_at, acknowledged_at nullable |

## Scope constraints
Every relationship must refer to the same project; use composite foreign keys or transaction-level validation backed by tests. Do not trust a client projectId or task owner field to grant permission. Principals are credentials; display labels are not.
Raw tokens never enter DB/logs. Hash random bearer credentials using a suitable cryptographic hash; enforce sufficient entropy and constant-time comparisons as applicable. V1 bootstrap is a local admin command, not an unauthenticated internet endpoint.

## Atomic snapshot acceptance
Authorize principal -> lock session and project row -> validate active epoch, current expected ownership and limits -> check replay -> verify all blobs ready -> insert snapshot/entries -> advance latest only when revision newer -> update desired group revision/key or mark recompute pending -> insert ordered event/outbox -> save idempotent response -> commit.
The same principal/idempotency key and same hash returns same response. Different hash is 409.
Uploading blobs precedes this transaction. Unreferenced blobs do not represent an accepted snapshot.
A manifest that arrives late cannot roll back session head.

## Event ordering
Lock project row while advancing event_seq and committing events. This is deliberately serialized per project for pilot scale. SSE replays by committed seq; sequence timestamps are not ordering.
Durable outbox dispatcher sends analysis/job intents to pg-boss; crash before marking published causes repeat enqueue. Candidate keys and worker result constraints prevent duplicate authority. Poll outbox on startup and periodically.

## Current-state read
Return epoch, groupRevision, desired candidate, latest snapshot per session, session freshness, issues and current check results in one consistent database snapshot plus eventCursor. Clients then replay events after that cursor.
At least once is the contract; reducer is idempotent. Retain pilot events 7 days; an older cursor receives RESYNC_REQUIRED. Do not silently skip.

## Decisions
Only lead can approve/reject a proposal using expected approvedRevision compare-and-swap. Approval and new project event commit together. Simultaneous decisions receive one success and one conflict; no last-write-wins authority.

## Migrations
Numbered immutable migrations, one owner, forward fix instead of rewriting accepted history. Unit tests do not use a database. Explicit integration tests create isolated local test databases; never use a real team's database or share mutable fixtures between worktrees.
