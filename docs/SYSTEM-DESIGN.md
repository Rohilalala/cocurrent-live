# System design

## Components and trust boundaries

```mermaid
flowchart LR
 H[Human + native Claude/Codex] --> S[Command skill and native adapter]
 S --> M[Local stdio MCP bridge]
 M --> C[Local companion per worktree]
 C -->|Authenticated HTTPS| A[Coordination API]
 W[Saved worktree files] -->|Chokidar + reconciliation| C
 A --> P[(PostgreSQL: revisions, graph, jobs, events)]
 A --> B[(Project-scoped blob storage)]
 P --> R[Single integration runner]
 B --> R
 R --> G[Private Git assembly]
 G --> T[Constrained test container]
 T --> A
 A -->|Cursor replay / SSE| C
 C -->|Supported checkpoint context| S
```

The MCP bridge is a thin local adapter; it does not own durable team state. The companion owns a worktree binding, filesystem capture, reconnect cursor and latest local context cache. The server is authoritative for membership, approved spec revisions, task intent leases, events and candidate state. PostgreSQL also holds pg-boss jobs to avoid a separate Redis service in the pilot. Immutable blobs live in a project-namespaced host volume with digest checking.

## Before execution

The lead's native agent produces a proposed graph from a controlled source manifest and prompt. The API checks JSON Schema and semantic invariants. Lead review exposes added/changed/retired IDs and consumer impact. Successful confirmation commits approval, revision increment and outbox event atomically. A define request names actual IDs and expected revision. The context engine closes required typed relationships, includes global constraints, checks scope and returns canStart plus a hashed bundle. This transaction registers intent and lease; no coding starts with a stale or incomplete mandatory bundle.

## During execution

Each companion watches the real worktree root and rescans on startup, reconnect, branch change and periodic reconciliation. It captures a full overlay relative to the epoch baseline, uploads missing bounded blobs, then submits the manifest. The server rejects mismatched epochs and stale sequences. Each accepted snapshot updates lightweight overlap/contract impact findings and invalidates affected candidates. The scheduler selects latest fresh snapshots in deterministic session order and coalesces duplicate jobs by candidate identity.

The runner builds a synthetic tree for each participant from the same base in private Git storage, then assembles them in stable order. Conflicts stop code checks and return evidence. A clean tree is mounted into an isolated test execution environment with a lead-approved, immutable check profile. Results include actual exit status, bounded logs and coverage. A candidate may pass historically yet already be superseded when its event is delivered.

## Concurrency and persistence

PostgreSQL transactions serialize revision changes per project using an advisory/row lock plus compare-and-swap expectedRevision. requestId deduplicates a canonical request body; same ID with different content is a conflict. Event sequence is monotonic per project. A transactional outbox prevents approved revisions without corresponding events. Reconnect replays after the saved cursor; if retention has expired, send reset_required and force an authoritative refresh. pg-boss delivery is treated as at-least-once; handlers remain idempotent.

## Failure boundaries

An offline companion can show its last context as stale but cannot claim live coordination. It queues bounded local capture and resends only the latest reconciled snapshot after reconnect. An API restart recovers state from PostgreSQL. A runner crash leaves a leased job retryable with a new attempt ID and bounded retry count; never manufacture a pass from missing exit data. A corrupted/missing blob invalidates that snapshot. Expired member leases are visible and excluded only according to explicit candidate selection policy, with exclusions shown.

## Pilot constraints

One TS repository, one baseline epoch, one expensive container job, no cluster and no graph database. PostgreSQL adjacency records and in-memory indexes suffice for the stated bounded graph. Per-worktree companions support multiple sessions on one physical machine; identity is project + device + worktree + native session, never hostname alone. Session enrollment enforces one writer per tracked worktree.
