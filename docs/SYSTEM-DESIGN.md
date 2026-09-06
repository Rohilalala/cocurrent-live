# System design
Version 0.1.0 · implementation specification, not runtime evidence

## Components and ownership
Local companion (aditya-jee): watches registered source, captures immutable overlays, maintains SQLite outbox/cache, serves local HTTP over Unix domain socket, transports events.
Native adapters (satyam): hooks, stdio MCP bridge, small skills, capability doctor. They do not spawn the user's coding agent.
Backend (aditya): authentication, project/task/session state, epoch registration, snapshot acceptance, serialized event cursor, candidate scheduling and permissions.
Analysis and runner (priyanshu): deterministic routing, Git candidate assembly, check execution and evidence.
Web and synthetic fixture (aayush): project work map, decisions, candidate freshness, tests and demo.

## Topology
~~~mermaid
flowchart LR
  A[Native agent] <--> H[Hooks and MCP bridge]
  H <--> D[Local companion]
  W[Saved working tree] --> D
  D <--> L[(SQLite)]
  D -->|HTTPS writes| S[Control API]
  S -->|SSE events| D
  S <--> P[(PostgreSQL)]
  S <--> B[Project-scoped blob store]
  S --> O[Outbox and pg-boss]
  O --> R[Team runner]
  B --> R
  R --> S
  S <--> U[Live dashboard]
~~~

## Invariants
INV-01: product operations never mutate a participant's index, branch, refs or working files.
INV-02: current status is evaluated only against the group's exact current candidate key.
INV-03: all source access, records, blobs, jobs and event streams are scoped by authenticated project.
INV-04: observed/proposed data cannot advance approved contract state.
INV-05: server-assigned project event order is commit order, not client timestamps.
INV-06: an unknown/disconnected/provisional participant prevents an unqualified “all current” state.
INV-07: one session is the only registered writer for its workspace binding.
INV-08: retries can repeat delivery; consumers must deduplicate side effects.
INV-09: test execution is isolated and has a validated administrator-defined check profile.
INV-10: no agent credentials, private transcripts or provider auth files enter Cocurrent.

## Live flow
1. Capture eligible saved changes after 1 second quiet; maximum provisional sample interval 5 seconds. Values are configurable by the lead, not by arbitrary source files.
2. Hash blobs, persist local snapshot/outbox transaction, upload missing objects, then submit manifest.
3. API validates project, epoch, revision, limits and hashes, accepts manifest and appends event in one transaction.
4. Cheap router compares declared contract paths and explicit consumer task IDs immediately. Background graph enrichment uses TypeScript imports and union of old/new graphs.
5. Route alert to affected session inbox and UI. Persist its issue/revision before notification.
6. SSE receiver stores event and cursor atomically in SQLite. Hook asks local inbox for relevant deltas.
7. Adapter emits only bounded trusted context framing with observed material clearly labeled as data.
8. Independently select group candidate, enqueue verification and publish status.
9. Candidate result is immutable evidence. API changes current projection only if candidate key still matches.

## Agent timing
Human sees SSE alert without waiting for a model. Agent can read context only when its host processes the hook output in a model request. An already prepared call may still run. Optional preflight deny interrupts a supported call for a configured incompatible shared contract; it is a guardrail, not complete enforcement. A background shell is not re-gated on every filesystem write.

## Consistency
One project_state row contains next event sequence and group revision. Lock it while assigning sequence, writing state and outbox. Rollback reverts all. Do not use PostgreSQL sequence allocation alone as proof of commit order: concurrent commits can publish out of order.
Each write has idempotencyKey and canonical request hash. Identical replay returns original result; different payload with reused key returns 409.
Session snapshot identity is (project, epoch, session, revision). Lower late revisions are recorded as stale or rejected, never promoted.
Server time measures receipt; client time is diagnostic only.
Events are delivered at least once. Cursor gaps trigger replay or state resync. PostgreSQL NOTIFY may wake publishers but is not the durable event source.

## Scheduling
One running candidate per group plus one newest pending candidate. Mark replacement candidates superseded. Finish at least one run every bounded interval under continuous edits; do not cancel forever. Cheap merges may run for every stable candidate, expensive checks coalesce. A runner lease has a fencing token. Late completion from an expired lease cannot publish an authoritative result.
Candidate key includes ordered source snapshot IDs, epoch/base, contract revision set, check profile hash, toolchain and runner image digest. Exact serialized order is defined in CONTRACTS.
Scope “all” means all selected active group sessions, not every person in the organization.

## Scale budget
Pilot upper bound: 10 sessions, stable snapshots throttled to at most one per second each, sustained budget two snapshots/second/project through coalescing. A manifest is capped at 256 KiB and source deltas at 10 MiB/snapshot. Cheap metadata load is modest; builds dominate compute.
Start one API, one DB, one persistent volume, one team runner with two execution slots. Limit one expensive job/group. No Kafka, Kubernetes, distributed graph store or peer-to-peer synchronization.

## Failure isolation
Companion offline: continue local work, queue latest snapshot, show stale context; do not claim exclusive coordination.
API unavailable: hooks use cache with freshness label and return promptly.
Blob incomplete: snapshot never becomes accepted/current.
Parser failure: report unknown coverage and use explicit subscriptions.
Merge conflict: no synthetic resolution; stop candidate at merge-conflict.
Runner crash: lease expires, job retried; immutable attempt results retained.
DB unavailable: no new accepted state; UI shows disconnected.
Provider unavailable/limited: user can continue non-AI work; Cocurrent never moves usage to another account.

## Evolution
After pilot evidence: richer symbol dependency analysis, multiple epochs/history reconciliation, isolated preview environments, team SSO, stronger hosted sandboxes, multi-repository contracts. AI semantic review is optional later and must not become necessary for the core loop.

## Detailed specifications
[Snapshots](SNAPSHOTS.md), [Adapters](ADAPTERS.md), [Verification](VERIFICATION.md), [Contracts](CONTRACTS.md), [Data](DATA-MODEL.md), [Security](SECURITY.md).
