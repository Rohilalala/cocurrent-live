# Database and durable state

PostgreSQL is the authoritative store. Aditya owns migrations. Use explicit foreign keys, project-scoped keys, uniqueness and transactional revision changes. Graph JSON is immutable by revision; normalized nodes/edges are query indexes of the same accepted content, not independent mutable truth.

| Table | Key and important fields | Invariant |
|---|---|---|
| projects | id, name, leadMemberId, activeSpecRevision, configurationRevision, epochId | One designated lead; revision updated by CAS. |
| members/devices | project+member; deviceId, credentialHash, revokedAt | Server derives actor from auth; no model credentials stored. |
| invites | tokenHash, project, role, expiry, redeemedAt | One-time, member-only by default. |
| spec_proposals | project+proposalId, baseRevision, graphJSON, proposalHash, state | Immutable content; updates require new proposal. |
| spec_revisions | project+revision, graphHash, sourceManifest, approvedBy, approvedAt | Append-only approved history. |
| graph_nodes/edges | project+revision+id; typed endpoints | Foreign keys keep revisions isolated. |
| approvals | challengeId, proposalHash, actor, expiry, consumedAt | Single-use confirmation, no agent boolean. |
| sessions/intents | sessionId, device/worktree binding, task IDs, intentRevision, heartbeat | A session has one active intent revision. |
| scope_leases | project+leaseId, owner session, patterns, expiry, exceptionId | Transactional overlap decision; advisory filesystem scope. |
| snapshots | project+session+sequence, epoch, manifestHash, revisions | Complete immutable overlay; sequence conflict rejected. |
| blobs | project+sha256, size, storageKey, references | Project isolation; referenced blobs retained. |
| candidates/attempts | candidate hash; attemptId, status, inputs, profile/image digests | Evidence identity independent of retry identity. |
| attempts + project_attempt_cursor (migration 0002) | attemptId, projectId, candidateDigest, ordinal, requestId, requestDigest; per-project counter and current-attempt pointer | Server-assigned ordering, allocated in one transaction before dispatch. Ordinals are positive, monotonic for committed allocations per project, and bounded by the JavaScript safe-integer ceiling in the schema. Gaps are harmless; there is no contiguity guarantee. A retry of the same candidate digest is a NEW attempt; a redelivered dispatch request id with identical resolved input returns the SAME attempt, and the same id with different input is refused. Ordering is not a clock and a runner-supplied ordinal is not authority. |
| findings | project+stableKey, candidate/revision, status, severity, evidence | Newer relevant evidence controls current state. |
| events/outbox | project+sequence, type, payloadRef, delivery state | Commit domain change and outbox together. |
| idempotency | actor+requestId, bodyHash, result, expiresAt | Same ID never accepts different body. |

Proposed indexes: active sessions by project/epoch, latest snapshots by session sequence descending, graph edge reverse traversal by revision/to/type, candidate status/createdAt, events by project/sequence. Use JSONB for immutable payloads and structured query columns for indexed predicates. Do not add a graph DB for the pilot size.

The companion's per-worktree SQLite holds binding, cached approved bundle, last event cursor, pending latest snapshot manifest and upload acknowledgements. Credentials live in owner-only local storage/OS credential facility; do not commit them. A lost cache is rebuildable after pairing, while a lost server DB loses approved history unless restored from backup.

Retention defaults to propose at FND-01: events seven days; superseded source blobs 24 hours after no referenced active evidence; candidate metadata seven days; approved spec/audit retained. Garbage collection must mark references transactionally and never delete active evidence inputs. Pilot cleanup is operator-initiated with dry-run output; destructive execution needs explicit operator authorization. Backups include DB and referenced blobs consistently.
