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
| runner_jobs + pending_dispatches (migration 0003) | attemptId PK, projectId, candidateDigest, ordinal, job JSONB, jobDigest; pending row keyed by attempt | Durable dispatch PREPARATION, written in the same transaction as the attempt allocation. One job per attempt: the primary key prevents a SECOND job row, the composite foreign key binds (attempt, project, candidate, ordinal) to the attempt row, and CHECK (job_digest = candidate_digest) compares two digest COLUMNS — it does not hash the JSONB and cannot detect a payload edit. Having no UPDATE method is an application restriction, not database-enforced immutability. The payload-integrity check is the recomputation of candidateDigest from the stored job on every read, which refuses a row whose payload no longer hashes to its candidate. Reading the current dispatch is a single joined statement, so pending eligibility, current-attempt identity and the job come from one snapshot; it remains a read valid at that snapshot and never a lease. pending_dispatches carries no status column and is not a queue state machine: presence means prepared and never consumed, and currentness is derived from project_attempt_cursor.current_attempt_id so a newer attempt supersedes an older pending row without updating it. Preparation is not execution, not a lease, and not proof of provenance. |
| attempts + project_attempt_cursor (migration 0002) | attemptId, projectId, candidateDigest, ordinal, requestId, requestDigest; per-project counter and current-attempt pointer | Server-assigned ordering, allocated in one transaction before dispatch. Ordinals are positive, monotonic for committed allocations per project, and bounded by the JavaScript safe-integer ceiling in the schema. Gaps are harmless; there is no contiguity guarantee. A retry of the same candidate digest is a NEW attempt; a redelivered dispatch request id with identical resolved input returns the SAME attempt, and the same id with different input is refused. Ordering is not a clock and a runner-supplied ordinal is not authority. |
| findings | project+stableKey, candidate/revision, status, severity, evidence | Newer relevant evidence controls current state. |
| events/outbox | project+sequence, type, payloadRef, delivery state | Commit domain change and outbox together. |
| idempotency | actor+requestId, bodyHash, result, expiresAt | Same ID never accepts different body. |

Proposed indexes: active sessions by project/epoch, latest snapshots by session sequence descending, graph edge reverse traversal by revision/to/type, candidate status/createdAt, events by project/sequence. Use JSONB for immutable payloads and structured query columns for indexed predicates. Do not add a graph DB for the pilot size.

The companion's per-worktree SQLite holds binding, cached approved bundle, last event cursor, pending latest snapshot manifest and upload acknowledgements. Credentials live in owner-only local storage/OS credential facility; do not commit them. A lost cache is rebuildable after pairing, while a lost server DB loses approved history unless restored from backup.

Retention defaults to propose at FND-01: events seven days; superseded source blobs 24 hours after no referenced active evidence; candidate metadata seven days; approved spec/audit retained. Garbage collection must mark references transactionally and never delete active evidence inputs. Pilot cleanup is operator-initiated with dry-run output; destructive execution needs explicit operator authorization. Backups include DB and referenced blobs consistently.
