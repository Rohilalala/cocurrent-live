# MCP collaboration: source-backed implementation plan

Stage 1 output. Planning and read-only diagnostics only; no application source was changed to produce it.
Source: branch `codex/mcp-collaboration`, base and HEAD `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` (equal to the fetched `origin/main`).
Companion files: [ACCEPTANCE.md](ACCEPTANCE.md) (numbered scenarios) and [STATE.md](STATE.md) (actual Git state, commands, exits, open decisions).

Governing rules: [PRODUCT-RULES.md](../PRODUCT-RULES.md), [CONTRACTS.md](../CONTRACTS.md), [SNAPSHOTS.md](../SNAPSHOTS.md), [VERIFICATION.md](../VERIFICATION.md), [INTENT-LIFECYCLE.md](../INTENT-LIFECYCLE.md), [demo-platform/API-CONTRACT.md](../demo-platform/API-CONTRACT.md). Where this plan and a rule disagree, the rule wins and this plan is wrong.

---

## 1. Summary

**What exists today (traced through code, not docs).** Two working halves that do not know about each other, plus a refusal-only registry:

1. **Pilot surface `/pilot/v1`** ([apps/server/src/pilot/](../../apps/server/src/pilot/routes.ts)): real users, organizations, projects, PM/member authority, task roles, per-workspace device pairing and credentials, PM-published knowledge/notes/files, proposals with browser-only review, a deterministic role-filtered context bundle, and observed session activity. Claude Code hooks deliver it per prompt; a 5-tool stdio MCP bridge reads it. Integration-tested against the real backend on 2026-09-07; never demonstrated in a real `claude` session on `main`.
2. **Demo verification** ([apps/server/src/demo-runtime.ts](../../apps/server/src/demo-runtime.ts) + [demo/service/start.mjs](../../demo/service/start.mjs)): snapshot admission, candidate identity, attempt ordinals, dispatch preparation, a real Docker runner with private Git assembly, stored results, current/stale/historical status. It runs from a **trusted bootstrap file** naming exactly two sessions, reads both worktrees **from inside the server process**, and authenticates everything with one shared local token.
3. **`/v1/operations/*`** ([apps/server/src/server.ts:81-160](../../apps/server/src/server.ts)) validates the 22 catalogued operations and answers `CAPABILITY_MISSING` for every one. `/v1/snapshots`, `/v1/sessions/heartbeat` and `/v1/events` answer 501.

Nothing links a pilot member/device to a verification session. There is no shared work session, no scope claim on `main`, no durable event log, no per-worktree companion process, no blob upload, no approved-spec store (approval exists only as a bootstrap file), no messages, plan steps or handoff, and no Codex live delivery.

**Architecture decision.** One collaboration module inside `apps/server`, served on the existing pilot listener, using pilot device credentials for participant identity and pilot browser sessions for human authority acts. Operations reuse the registry names and wire schemas in `specs/commands.json`/`specs/protocol.schema.json` and are served at `POST /pilot/v1/operations/:operation`. Each shared work session ("room") owns its own verification `projects` row, so the existing attempt/dispatch/snapshot tables are reused unchanged. Every room mutation serializes on the room row and writes a request-ledger entry and ordered events in the same transaction. A per-worktree companion process captures and uploads saved source, pulls events and heartbeats; hooks and the MCP bridge stay thin and share the companion's local SQLite state for ordering.

**Milestones.** M0 baseline and probes → M1 durable primitives and consistency fixes → M2 approved spec/profile store and room configuration → M3 participants, claims and the MCP start path → M4 companion transport and room verification (**first vertical slice complete**) → M5 ordered local delivery and live updates for both clients → M6 messages, plan steps, acknowledgements and scope change → M7 handoff and recovery → M8 packaging, doctor and native acceptance. Details in §10.

---

## 2. Source inventory and gaps

### 2.1 Workflow trace

Legend: **impl** = code exists and is unit-tested; **integ** = exercised against the real server and PostgreSQL; **native** = observed in a real Claude Code or Codex session; **—** = missing.

| Workflow | Where it lives | impl | integ | native | Gap for this workstream |
|---|---|---|---|---|---|
| Device pairing, one credential per workspace binding | `pilot/routes.ts:674-1060`, `packages/adapters/src/pilot-cli.ts:130-235`, `pilot-client.ts:210-295` | yes | yes (evidence rows 1-2, 28) | — | Reuse as participant identity. |
| Knowledge/notes/files context, role-filtered, hashed | `pilot/context.ts`, `pilot/project-routes.ts:590-639` | yes | yes (rows 17-18) | — | Read is not one consistency point (D1). Not approved spec. |
| Claude hooks SessionStart / UserPromptSubmit / SessionEnd | `pilot-cli.ts:397-550`, `pilot-hooks.ts` | yes | hook binary only (rows 20-27, 31) | — on `main` | Lost-update state (D4); no during-turn checkpoint on `main`. |
| MCP bridge (identity, context, files, file, publish_note) | `packages/adapters/src/pilot-mcp-server.ts:84-133` | yes | via CLI paths | — | No collaboration tools. |
| Observed session activity / recency | `project-routes.ts:642-890`, migration 0005 `pilot_session_activity` | yes | yes (row 24) | — | Prepared hash ordered by arrival (D2). Not linked to any work session. |
| Pilot proposals (review/publish browser-only) | `pilot/proposal-routes.ts`, migration 0006 | yes | yes (`test/pilot-proposals.integration.ts`) | — | Writes a note, never an approved spec. |
| Approved spec store and lead approval | only `demo/service/start.mjs:62-110` bootstrap `approval.json` | bootstrap only | demo only | — | **Missing**: no `spec_proposals`/`spec_revisions`/`approvals` tables despite docs/DATA-MODEL.md. |
| Declared intent, scope claim, admission | `packages/contracts/src/boundaries.ts:284-400` (`decideCanStart`), `DefineGateway` (`define-gateway.ts`) | pure logic only | — | — | **Missing** on `main`; branch version has two admission/replay defects (§2.4). `DefineGateway` has no transport. |
| Shared work session / room | — | — | — | — | **Missing.** |
| Saved-file observation and capture | `apps/companion/watcher/`, `proof/lib/capture.mjs`, `proof/lib/scheduler.mjs`, `demo/index.mjs` | yes | inside `demo/service` only | — | Runs **in the server process** against local paths; no companion process, no durable local state. |
| Snapshot and blob transport | — | — | — | — | **Missing**: server reads `blobsDir` on its own disk; `/v1/snapshots` is 501. |
| Snapshot admission | `demo-runtime.ts:349-501` | yes | yes (`test/demo-runtime.integration.ts`) | — | Exact retry refused (D3); participants fixed at construction (`:320`). |
| Candidate, attempt ordinal, dispatch | `demo-runtime.ts:569-641`, `attempts.ts`, `dispatch.ts`, migrations 0002-0003 | yes | yes | — | Reusable per room as-is. |
| Private assembly and container run | `apps/runner/src/demo-runner.ts`, `apps/runner/proof/assembly.mjs` | yes | Docker run recorded in `demo/service/integration.mjs` | — | Operator config paths; runner test reads untracked absolute paths (known). |
| Stored result, current vs historical, status | `demo-runtime.ts:812-1029`, `packages/analysis` projection/clearance | yes | yes | — | Status reachable only via shared-token `/demo/status`. |
| Events | `/demo/events` in-memory SSE (`demo-server.ts:196-240`); `pilot_activity` audit feed | yes | yes | — | No sequence, no cursor, no replay, no audience (D5). |
| Messages, plan steps, handoff, acknowledgement | — | — | — | — | **Missing.** |
| Codex delivery | MCP tools only (onboarding/COMPATIBILITY.md rows 4-5 "no") | MCP only | — | — | Hooks not installed by the connector. |
| Registry operations `/v1/operations/:op` | `server.ts:81-160` | refusal | refusal | — | Every op `CAPABILITY_MISSING`. |

### 2.2 Conflicting or superseded evidence, resolved against code

| Claim | Where | Current truth at `a31d8bb` |
|---|---|---|
| `demo-cli.js` never mounts pilot routes (Blocker 1) | CLIENT-INTEGRATION-EVIDENCE.md | **Superseded.** `apps/server/src/demo-cli.ts` now calls `loadPilotConfig()` and passes `pilot`. `pilot-serve-cli.js` remains the supported pilot entry. |
| Proposal routes are 404 (Blocker 2) | CLIENT-INTEGRATION-EVIDENCE.md | **Superseded.** `registerProposalRoutes` is called from `project-routes.ts:474`; migration 0006 exists. |
| "integration tested: nothing" | CLIENT-CONNECTOR.md §Still pending | **Superseded** by the 31-row integration table in CLIENT-INTEGRATION-EVIDENCE.md. "human-Claude verified: nothing" still holds on `main`. |
| Native two-session delivery OBSERVED (Claude 2.1.266) | `codex/live-context-sync` reports | Branch-only, predates the three reproduced defects, on a client version no longer installed (2.1.274 now). Historical input, not current evidence. |
| Every operation answers 501 | docs/CONTRACTS.md §HTTP status mapping | True for `/v1`; false for `/pilot/v1` and `/demo/*`, which are implemented. |
| apps/server "validates and refuses every operation" | apps/server/AGENTS.md | Stale for pilot/demo; still true for `/v1`. |
| Tables for spec proposals, approvals, intents, leases, findings, outbox, idempotency | docs/DATA-MODEL.md | **Planned only.** Migrations 0001-0006 contain none of them. |
| All client capabilities NOT_TESTED | docs/CLIENT-CAPABILITIES.md | Still true for Codex. Claude has CAP-01 print-mode evidence on Windows 2.1.241 (superseded fixture) and hook-binary runs; no macOS interactive native evidence on `main`. |

### 2.3 Defects on `main` found by inspection (reproduce before fixing)

| ID | Defect | Evidence | Planned fix |
|---|---|---|---|
| D1 | Context read spans four independent statements, so a receipt revision can disagree with the content it describes. | `loadContextSources` issues separate `pool.query` calls (`project-routes.ts:238-291`); the branch reproduced "revision 1 receipt carried revision 2 content". | M1: one `REPEATABLE READ READ ONLY` transaction per read, returning a delivery vector (§7.4). |
| D2 | A delayed older `context.prepared` overwrites the newer prepared hash. | `ON CONFLICT ... prepared_bundle_hash = COALESCE(EXCLUDED..., existing)` (`project-routes.ts:838-848`): the latest arrival wins, not the latest issue. | M1: accept `context.prepared` only when the issued delivery's vector is newer than the stored one. |
| D3 | An exact snapshot retry is refused as `SEQUENCE_NOT_MONOTONIC` instead of returning the prior outcome. | Sequence check precedes the idempotency check (`demo-runtime.ts:444-461`); docs/SNAPSHOTS.md requires an idempotent ack. | M4: look up `(session, sequence)` first; same manifest → prior result, different manifest → conflict, lower unseen → stale. |
| D4 | Session delivery state is read-choose-rename across hook processes: a lost update, and output is written before any ordering guard. | `writeSessionState` (`pilot-client.ts:429-439`); `commandHookUserPromptSubmit` writes stdout at `pilot-cli.ts:500` before persisting. | M5: SQLite compare-and-apply with an emit protocol (§7.4). |
| D5 | Verification events live in an in-memory emitter; a reconnect loses them and nothing can replay. | `demo-server.ts:196-240`. | M1: durable per-room event log with cursor replay and resync. |

Baseline failures that are **not** this workstream's to fix are listed in STATE.md (`validate_pack` "website" guide, 108-file `format:check`, the non-portable runner test).

### 2.4 Prior work: `codex/live-context-sync` @ `d581c0f`

Read-only review (`git diff a31d8bb..d581c0f`, 24 files, +4633/-53). It is **not** merged and is **not** a base. Reuse is by selective port, each behind a regression that fails first.

| Commit | Content | Verdict |
|---|---|---|
| `e786e0a` | One consistency point for a context read; late refresh cannot roll state back | **Port the server half in M1** with its integration test (`pilot-context-consistency.integration.ts`). The client half is replaced by §7.4 because it still has the cross-process lost update (coordinator P1). |
| `56b2ead` | `pilot_work_intents`, `parseDeclaredScope`, `compareScope`, `decideCoordinatedStart`, MCP `declare_intent` | **Port the pure scope parsing and symbol comparison in M3**, not the storage or routes. Defects to fix: (a) admission compares uncommitted rows in separate transactions, so incompatible declarations both start (coordinator P1); (b) the live row keeps only the last request id and `expectedRevision` is optional, so an old retry restores superseded intent (coordinator P2); (c) path overlap is only a warning, contradicting R10 and INTENT-LIFECYCLE ("overlap requires explicit resolution before canStart"). Migration `0007_pilot_work_intents.sql` is **not** reused; this branch's own 0007 supersedes it, so the old branch must never be merged afterwards. |
| `8be48cf` | `PreToolUse` during-turn checkpoint and the two-session rehearsal script | **Port in M5** behind the §7.4 emit protocol (the branch emits text before its ordering guard at its `pilot-cli.ts:532/632`). Re-verify `additionalContext` on the installed 2.1.274; the current official hook reference now lists it for `PreToolUse`. |
| `fe3dbad`, `d581c0f` | `changes` names its comparison state; truncated-state recovery test | Port the test idea into the SQLite store's crash-recovery test (M5). |

The coordinator's reproduction fixtures in `.cocurrent-local/coordinator-context-d581/` were read for their schedules only. They must not be copied, imported or pointed at another worktree's database.

---

## 3. Revision and identity domains

These never substitute for one another. Every response that carries more than one names each field separately.

| Name | Owner and storage | Advances when | Used for | Never used for |
|---|---|---|---|---|
| `contextRevision` | `pilot_projects.context_revision` | Knowledge import, note publish, file share, proposal publish | Pilot knowledge freshness | Approval, verification identity |
| Knowledge revision | `pilot_knowledge_revisions.revision` | Knowledge import | `expectedKnowledgeRevision` CAS | Approved graph |
| `specRevision` | new `collab_spec_revisions.revision` per pilot project | Lead approval of a proposal digest | Approved task context, snapshot admission, candidate identity | Pilot knowledge |
| `memberGeneration` | new `pilot_memberships.generation` column | Role or authority change | Ordering context deliveries at an unchanged `contextRevision` | Authorization (always re-resolved) |
| Participant `generation` | `collab_participants.generation` | Rejoin after leave, device re-pair | Local-state identity; any mismatch discards local state | Ordering within one binding |
| `intentRevision` | `collab_intents.revision` per participant | Accepted `define`/`change`/`resume`/transfer | CAS on the participant's own declaration | Room-wide ordering |
| Room `revision` | `collab_rooms.revision` | Any committed room mutation | Room-wide CAS where needed; delivery vector component | Event cursor (the sequence is separate) |
| Event `sequence` | `collab_rooms.last_event_seq` | Each emitted event | Cursor replay and resync | Content version |
| Source identity | `session_snapshots (project_id, session_id, sequence, manifest_hash)` | Each admitted capture | Candidate selection | Intent |
| Candidate digest / attempt ordinal | `attempts`, `project_attempt_cursor` (0002) | New selection / each dispatch | Evidence identity and clearing order | Wall clock |
| `epochId` + `baseCommit` | `collab_rooms` mirrored into `projects.epoch_id` | Lead baseline transition | Snapshot admission | Branch names |
| Profile digest + image identity | new `collab_check_profiles` | Lead approval | Candidate identity | Participant scripts |

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph "Participant machine, one per worktree"
    H[Human + native Claude Code or Codex]
    SK[/co-current skill/]
    HK[Hooks: SessionStart, UserPromptSubmit, PreToolUse]
    BR[stdio MCP bridge: cocurrent-pilot-mcp]
    CP[Companion process: watch, capture, upload, heartbeat, event pull]
    DB[(Local SQLite: sequence reservations, event cursor, delivery vector)]
    WT[Saved worktree files]
    H --> SK --> BR
    H --> HK
    HK --> DB
    BR --> DB
    CP --> DB
    WT -->|Chokidar + 30s reconciliation| CP
  end
  subgraph "Shared host, loopback + forward"
    API[apps/server pilot listener: /pilot/v1 + /pilot/v1/operations/:op]
    PG[(PostgreSQL: pilot_*, collab_*, projects, attempts, runner_jobs, session_snapshots, attempt_results)]
    BS[(Room-scoped blob store)]
    SCH[Per-room scheduler, one runner job on the host]
    RUN[Runner: private Git assembly + constrained container]
    WEB[Browser dashboard: lead approval, room configuration]
  end
  BR -->|device credential| API
  HK -->|device credential| API
  CP -->|device credential: blobs, snapshots, events, heartbeat| API
  WEB -->|browser session + Origin check| API
  API --> PG
  API --> BS
  PG --> SCH --> RUN
  BS --> RUN
  RUN -->|process facts| API
```

| Component | Owns | Does not own |
|---|---|---|
| Server collaboration module (`apps/server/src/collab/`) | Membership resolution, rooms, participants, intents and claims, ledger, events, messages, plan steps, handoffs, spec/profile approval records, room verification composition | Any worktree, any model call, any native credential |
| Pilot surface (existing) | Users, devices, pairing, knowledge/notes/files, browser sessions | Collaboration state (it only gains a `generation` column and an optional collaboration section in delivery) |
| Verification core (existing `demo-runtime.ts`, `attempts.ts`, `dispatch.ts`, `service.ts`, runner) | Admission, candidate identity, dispatch, execution, results, currency | Participant selection policy (moves to the room) |
| Companion process (`apps/companion/src/`) | Watching one bound worktree, full-overlay capture, blob upload, sequence reservation, heartbeat, event pull, receipts, local SQLite | Authorization, approvals, context rendering |
| MCP bridge (`pilot-mcp-server.ts`) | Tool schemas, request ids, bounded retries, rendering server answers | Durable state (reads the companion's SQLite only for ordering) |
| Hooks (`pilot-cli.ts hook …`) | Deterministic context refresh at client checkpoints, emit protocol | Blocking tools, interpreting prompts or transcripts |
| Dashboard (`apps/web`, plain ES modules) | Human authority acts: approve spec/profile, configure room, force release | Participant work |

Trust boundaries are unchanged from docs/SYSTEM-DESIGN.md: the server re-resolves identity and membership on every request; bodies carry selectors only; approval never comes from a device credential or a model-supplied field; runner input comes only from server-resolved jobs.

**Deliberately not built:** a model API call, a hidden reasoning service, transcript scraping, provider-account switching, an autonomous harness, a collaborative IDE, remote agent control, forced interruption, Claude Code *channels* (research preview behind `--dangerously-load-development-channels`, and it wakes an idle session with outside events), and Codex `codex queue` injection. Both would turn server events into model turns the human did not start.

---

## 5. Identity model and migration from existing IDs

Four things that must stay distinct:

| Concept | Record | Identity | Lifetime | Carries authority? |
|---|---|---|---|---|
| **Shared work session ("room")** | `collab_rooms` | `ws.<uuid>`; also the TEXT id of its own `projects` row | Created by the lead, closed by the lead | Pins baseline, spec revision and profile |
| **Participant binding** | `collab_participants` | `pt.<uuid>`; also its `session_snapshots.session_id` | Join → leave; survives reconnects, restarts and new native sessions | Owns intents, claims, plan steps, snapshots |
| **Native session attachment** | `collab_native_sessions` | `(participant, sessionKey)` where `sessionKey` is the existing hashed hook key, or a hashed Codex `session_id` | Per native client session; many per participant over time | None; observation only |
| **Transport connection** | not stored | MCP bridge / hook / companion process | One process lifetime | None |

Rules:
- A participant is resolved from the **device credential** plus the room. `join` for an existing active `(room, device)` returns that participant unchanged; reconnecting, restarting the client or opening a second native session never creates a second participant or moves ownership.
- One active participant per device across all rooms (a device is one paired workspace = one writer per tracked worktree). Joining a second room requires leaving the first, which requires releasing or handing off its claims.
- Native sessions attach through hook events that already carry `sessionKey`; attachment is observation for presence and delivery state only.

Migration strategy (additive, no renames):
- Keep `pilot_sessions` (browser), `pilot_session_activity.session_key` (native observation) and `session_snapshots.session_id` (verification participant) exactly as they are. The participant's `pt.<uuid>` becomes the `session_id` of its snapshots; the room's `ws.<uuid>` becomes the `projects.id` of its verification scope. Both match the existing `^[a-zA-Z][a-zA-Z0-9._-]{0,95}$` checks, so migrations 0001-0004 are reused without change.
- Registry-shaped outputs (`Binding.projectId`, `Binding.sessionId`, `Binding.deviceId`) use these prefixed text forms (`dev.<uuid>` for devices) because bare UUIDs can begin with a digit and fail the registry pattern.
- `pilot_session_activity` gains nothing; `collab_native_sessions` references it by `(device_id, session_key)`.
- `/demo/*` and the trusted-bootstrap service stay untouched; they remain the regression reference for the verification core.

---

## 6. Data model

One append-only migration `apps/server/migrations/0007_collab.sql` (M1-M3 parts may be split into 0007/0008/0009 as milestones land; never edit an applied file). All tables reference pilot UUID rows and are project-scoped.

| Table | Key columns | Invariants |
|---|---|---|
| `collab_spec_proposals` | `id`, `pilot_project_id`, `base_revision`, `graph jsonb`, `graph_hash`, `submitted_by_member`, `submitted_via`, `state pending/approved/rejected/superseded`, `request_id` | Content immutable; approval binds `graph_hash` + `base_revision`. |
| `collab_spec_revisions` | `(pilot_project_id, revision)`, `graph jsonb`, `graph_hash`, `proposal_id`, `approved_by_user`, `approved_at` | Append-only; revision = previous + 1 under project lock; only a browser lead act inserts. |
| `collab_check_profiles` | `id`, `pilot_project_id`, `profile jsonb`, `profile_digest`, `image_identity`, `state proposed/approved/retired`, `approved_by_user` | Digest recomputed from content on every read (docs/CONTRACTS.md). |
| `collab_rooms` | `id uuid`, `project_id text unique → projects(id)`, `pilot_project_id`, `title`, `lead_user_id`, `epoch_id`, `base_commit`, `spec_revision`, `profile_id`, `state open/closed`, `revision`, `last_event_seq`, `created_by` | The **lock row** for every room mutation. `spec_revision` ≤ project's latest approved. |
| `collab_participants` | `id uuid` (`pt.<uuid>`), `room_id`, `member_id`, `device_id`, `generation`, `state active/paused/left`, `joined_at`, `left_at`, `last_heartbeat_at`, `companion_version`, `worktree_ref` (companion-generated opaque id, never a path) | Partial unique `(device_id) WHERE state <> 'left'`; partial unique `(room_id, member_id) WHERE state <> 'left'`. |
| `collab_native_sessions` | `(participant_id, session_key)`, `client`, `first_seen_at`, `last_seen_at` | Observation only. |
| `collab_intents` | `participant_id` (one live row), `revision`, `task_ids`, `requirement_ids`, `summary`, `expected_spec_revision`, `admission granted/blocked`, `phase planning/implementing/verifying/paused/finished`, `progress` (≤ 500 chars) | CAS on `revision`; history in `collab_intent_history`. |
| `collab_claims` | `id`, `room_id`, `owner_participant_id`, `kind path/contract/symbol`, `value`, `mode exclusive/shared`, `shape` (symbols), `state live/offered/released`, `revision`, `granted_at`, `released_at`, `release_reason` | At most one **live exclusive** claim covering any path in a room is enforced by the admission transaction (a path prefix is not an index predicate). |
| `collab_request_ledger` | `(actor_device_id, operation, request_id)`, `body_hash`, `status`, `response jsonb`, `resulting_room_revision`, `created_at`, `expires_at` | Retained 7 days; same key + different `body_hash` → `REQUEST_ID_REUSED`. |
| `collab_events` | `(room_id, seq)`, `type`, `audience all/participants/lead`, `audience_participant_ids uuid[]`, `subject_ref`, `revision`, `summary` (≤ 240, no source/bodies), `payload jsonb` (ids and revisions only), `created_at` | `seq` allocated from `collab_rooms.last_event_seq` in the mutating transaction; retention 7 days or 10 000 per room. |
| `collab_receipts` | `(participant_id, kind event/context/ack, ref)`, `through_seq`, `bundle_hash`, `vector jsonb`, `recorded_at` (server clock) | Separate rows per fact kind (§7.6). |
| `collab_messages` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role` / room, `kind question/info/request_change/blocker`, `body` (≤ 2000), `refs jsonb`, `in_reply_to`, `state open/answered/resolved/withdrawn`, `revision` | Body readable only by sender, addressee(s) and lead; events carry ids only. |
| `collab_plan_steps` | `id`, `room_id`, `title`, `owner_participant_id`, `task_ids`, `claim_ids`, `state todo/doing/blocked/done`, `ordinal`, `revision` | Only the owner changes state; ownership moves only by handoff. |
| `collab_handoffs` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role`, `claim_ids`, `plan_step_ids`, `summary`, `checkpoint_sequence`, `checkpoint_manifest_hash`, `checkpoint_git_commit`, `state offered/accepted/declined/cancelled/expired`, `revision`, `accepted_by`, `acceptance_attestation` | Exactly one terminal transition; accept is compare-and-set on `revision`. |
| `pilot_memberships.generation` (ALTER, additive) | `integer not null default 1` | Bumped by the member PATCH route (`pilot/routes.ts:430-530`) whenever `task_role` or `authority` changes. |

Blobs live in `COCURRENT_COLLAB_DATA_DIR/<room project id>/blobs/<sha256>` (0700), written with exclusive create then rename, verified on reuse (same rules as `apps/companion/demo/index.mjs`).

---

## 7. Transactions and state transitions

### 7.1 Lock order

Every collaboration mutation opens one transaction and takes, in this order: (1) `collab_rooms` row `FOR UPDATE`; (2) the caller's `collab_participants` row; (3) any other participant rows in ascending id; (4) claim, message, plan or handoff rows. Spec approval that updates several rooms locks them in ascending id before anything else. Nothing takes a pilot table lock inside a room transaction, except reading membership with `FOR SHARE` where authority is decided.
`// ponytail: one lock per room; switch to per-claim advisory ranges only if a room ever exceeds the pilot's 5-8 participants.`

### 7.2 Request ledger (fixes coordinator P2)

1. Canonical body hash = `canonicalHash` of the validated `Input_<op>` without transport auth (docs/CONTRACTS.md).
2. Inside the room transaction, after the room lock: `SELECT` the ledger key. If present and hash equal → return the stored response with `replayed: true` plus a **freshly read** `current` block (current intent/claim revision and whether this participant still holds what the replay granted). A replayed grant never masquerades as current authorization. If the hash differs → `REQUEST_ID_REUSED` (409), nothing written.
3. If absent → perform the mutation, insert the ledger row with the response, commit.
4. Concurrent duplicates serialize on the room lock; the second sees the committed ledger row and replays.
5. Write operations additionally **require** `expectedIntentRevision` / `expectedRevision`; a missing precondition is `INVALID_INPUT`, never "latest wins".
6. After expiry (7 days) a reused id is treated as new but still bound by its revision precondition, so an old body cannot restore superseded state.

Regression (coordinator's sequence): request A creates revision 1 → B updates to revision 2 → exact retry of A returns A's stored response marked replayed with `current.intentRevision = 2`, and the database still holds B's scope.

### 7.3 Claim admission (fixes coordinator P1 and R10 compliance)

Inputs: the registry `Intent` (`taskIds`, `requirementIds`, `contractIds`, `plannedPaths`, `summary`, `expectedSpecRevision`, `expectedIntentRevision`) extended additively with `consumesContractIds` (shared) and `interfaces` (`[{symbol: "<scope>#<name>", shape}]`). Paths are relative POSIX patterns parsed with `packages/analysis` `parsePathPattern`/`patternsOverlap` (existing, code-point ordered) rather than the branch's local `pathsOverlap`.

Under the room lock, compare against every other participant's `live` or `offered` claims (stale lease is still compared):

| Mine vs theirs | Result |
|---|---|
| exclusive path overlaps exclusive path | **blocking** `SCOPE_CONFLICT` |
| contract in my `contractIds` also in their `contractIds` | **blocking** (both would change it) |
| my `consumesContractIds` vs their `contractIds` | warning `contract_dependency` (they may change what I consume) |
| same `symbol`, same `shape` | warning `shared_interface` |
| same `symbol`, different `shape` | **blocking** `INCOMPATIBLE_INTERFACE` |
| shared path / consume vs consume | no conflict |

Outcome: if no blocking conflict, the transaction inserts/updates claims (`live`), sets `admission = granted`, bumps intent and room revision, emits `claim.granted` (audience: all) and `claim.contested` warnings to affected owners, and returns `canStart` from `decideCanStart` fed with server facts (approved revision, prerequisites, ambiguity, scope eligibility, `verificationSetupComplete`). If blocked: intent stored with `admission = blocked`, **no claims**, `canStart = false`, conflicts listed; the existing owner receives `claim.contested`. Resolution paths: narrow scope (`change`), owner releases, handoff, or lead force-release (browser, audited). A second `define` never silently takes ownership.

Regression: two distinct paired devices in one room declare `User#id` as `string` and `number`; transaction A holds after inserting its claims; B is observed waiting on the room lock in `pg_locks`/`pg_stat_activity` (not a harness barrier both must pass); A commits; B returns `canStart: false` with `INCOMPATIBLE_INTERFACE`. The same test in two independent rooms returns `canStart: true` for both.

### 7.4 Context freshness, consistency point and ordered local delivery (fixes D1, D2, D4 and coordinator P1)

**Server.** A delivery read (`GET /pilot/v1/collab/context`, also used by hooks) runs in one `REPEATABLE READ READ ONLY` transaction and returns: the pilot knowledge bundle (existing builder), the approved task bundle (`packages/context` `buildContext` over the pinned `specRevision` and the participant's intent), a compact room section (others' live claims, open messages addressed to me, relevant events since my receipt cursor, verification currency), a combined `bundleHash`, and a **delivery vector** `V = (memberGeneration, contextRevision, specRevision, roomRevision)` plus the binding identity `(origin, pilot project, device, participant, generation)`. Each component is monotone, so for two snapshots componentwise `≥` is the time order; any incomparable pair is treated as unknown and forces a full refetch.

**Local store.** `node:sqlite` (stdlib in Node 24.20.0; no new dependency) at `<pilot home>/state/<binding digest>.sqlite`, WAL mode, `busy_timeout` 2000 ms. Hooks, the bridge and the companion open it. Rows are keyed by binding identity + native `sessionKey`; a binding mismatch discards the row.

**Emit protocol** (per hook or context tool call):
1. Fetch from the server (5 s deadline).
2. `BEGIN IMMEDIATE`; read the stored `(V_s, state)`.
3. If `V < V_s` or incomparable: commit nothing, emit only a short "newer context already delivered at V_s" receipt (never the older body), send no `context.prepared`.
4. If `V == V_s` and state is `emitted`: emit the unchanged receipt.
5. Otherwise write `(V, hash, state=emitting, attempt=<random>, pid)` and `COMMIT`; write stdout; then mark `emitted` and send `context.prepared` with the hash.
6. A later process that finds `emitting` whose pid is gone, or older than 30 s, treats it as not delivered and delivers in full.

`context.prepared` means "connector wrote this output", never "client injected" or "model read". Server side, `context.prepared` updates `prepared_*` only if the issued delivery's vector is newer than the stored one (fixes D2).

Regressions: the coordinator's two-process schedule against the real exported store (older worker pauses before commit; newer commits; older must neither persist nor emit); `SIGKILL` of a writer inside the transaction followed by recovery; parallel `PreToolUse` hooks for one turn emit one full bundle; role change at the same `contextRevision` and a re-pair each discard or supersede correctly.

### 7.5 Events

- Allocation: `last_event_seq + 1` on the locked room row, inserted in the same transaction as the change (the transaction is the outbox).
- Types (additive to the registry `Event.type` enum): `participant.joined/left/paused/resumed`, `intent.changed`, `claim.granted/contested/released/transferred`, `spec.approved`, `context.stale`, `room.configured`, `epoch.changed`, `snapshot.accepted`, `candidate.updated`, `finding.updated`, `message.posted/resolved`, `plan.updated`, `handoff.offered/accepted/declined/cancelled`.
- Audience filtering at read: `all`, explicit participant ids, or `lead`. Message and plan bodies are never in an event; readers fetch them through an authorized read.
- Relevance: computed per reader at read time — addressed to me, touching my claims' paths/contracts/symbols/tasks, my candidate, or my handoffs.
- Replay: `GET /pilot/v1/rooms/:roomId/events?after=N&limit≤200` returns the registry `EventPage`. `after` below the retained minimum returns `resetRequired: true`; the client then calls `status` + `context` for an authoritative resync and restarts from the returned `eventCursor`. SSE is not required; the companion polls every 5 s while healthy.

### 7.6 Delivery facts are separate rows

| Fact | Who records | Means | Does not mean |
|---|---|---|---|
| Event **receipt** | Companion after persisting a page locally (`POST .../receipts {throughSeq}`) | The participant's machine holds events through N | Any model saw them |
| Context **prepared/output** | Hook or bridge after step 5 above | The connector wrote bundle H at vector V to the client | The client injected it, or the model read it |
| Agent **acknowledgement** | Model calls `ack` with seq/hash/message id | The agent asserted it saw it | Understanding or compliance |
| **Resolved action** | Domain transition (message resolved, claim changed, handoff accepted) | That state change happened | That it was the right decision |

### 7.7 Presence

Companion heartbeat every 15 s (docs/INTENT-LIFECYCLE.md) with the registry `Heartbeat` fields; server stores `last_heartbeat_at` (server clock). Status reports `companion: observed (<45 s) / stale (45-90 s) / absent (>90 s)` and separately the native activity recency already computed by `recencyOf` (`project-routes.ts:671`). Labels describe received events only; "absent" never means "stopped", and nothing claims an agent is running. A participant absent > 90 s is listed as excluded from new candidates with that reason; its claims stay live until released.

### 7.8 Handoff

States: `offered → accepted | declined | cancelled | expired`.

- **Offer** (`handoff`): owner only; names claims/plan steps, a target participant or task role, a summary, and a checkpoint = the owner's latest admitted snapshot `(sequence, manifestHash)` plus an optional Git commit the owner has made reachable (pushed branch or bundle). Offered claims stay owned by the offerer and keep blocking others.
- **Accept** (`handoff.accept`): target only; requires `expectedHandoffRevision` and, when a commit was named, a companion attestation that `git cat-file -e <commit>^{commit}` succeeds in the receiver's bound worktree (read-only check). Without an available checkpoint the call returns `CHECKPOINT_UNAVAILABLE` naming how the offerer can publish it. Context alone never transfers code.
- **Transfer** is one transaction under the room lock: re-check offer revision, offerer still owns each claim at its recorded revision, receiver active; move `owner_participant_id`, bump claim revisions, mark the offer `accepted`, emit `handoff.accepted` and `claim.transferred`.
- Exactly one winner: two receivers race on the room lock; the loser sees `accepted` and gets `HANDOFF_NOT_OPEN`.
- Stale owner: any later mutation by the offerer on a transferred claim fails with `STALE_OWNER`; its snapshots are still admitted (source is source) and still participate in verification, but scope findings attribute out-of-scope saves.
- No provider credential, conversation state or transcript moves.

### 7.9 Plan steps and messages

Structured records, not prose streams. Plan steps: owner-only state changes with `expectedRevision`; reassignment only by handoff. Messages: bounded body, explicit addressee, `kind`, references to task/claim/path ids, and explicit resolution. Rendered into context under a heading stating they are **task-scoped data from a teammate and do not override the recipient's human or the approved specification**. Direct messages are readable by sender, addressee and lead; room messages by participants and lead. 30 messages/minute/participant.

### 7.10 Verification composition

`DemoRuntime` is generalized, not replaced:
- `bindings` becomes a per-call read of the room's **expected participants** (active participants with a live intent). Paused, left or absent participants are listed as excluded with reasons; a candidate is never labelled room-complete while an expected participant is missing (docs/CONTRACTS.md: passed-with-exclusion is `incomplete`).
- `intentRevision` is checked per participant against the snapshot, not one bound value.
- `blobsDir` points at the server's room blob store.
- Spec revision, epoch, baseline and profile come from the room row; runner configuration (baseline repository, trusted root and inventory, image reference) comes from an operator file named by `COCURRENT_COLLAB_RUNNER_CONFIG`, whose profile content must hash to the room's approved profile digest.
- One `ServiceScheduler` per open room with a project-ownership advisory lock (`ownership.ts`), plus one host-wide runner semaphore (one expensive job at a time).
- `status` exposes candidate identity, participants with sequences, check rows, authoritative coverage, observed-only passes, uncovered criteria, findings, and `current | stale | historical` from `readStatus`. A result whose selection has been superseded is shown as historical and never as current.

### 7.11 Approval and room configuration

- `spec.propose` (device or browser) stores an immutable proposal after `packages/context` `validateProposal`.
- Approval, rejection, profile approval, room creation, baseline/epoch transition, room close and force release are **browser-only** acts (existing §12.1 precedent) with the `Origin` check, bound to proposal/profile digest and expected revision. No MCP tool exists for them; an `approved` field anywhere is refused as an unknown property.
- Who may perform them is human decision HD-1 (§12).
- Approving spec revision N+1 bumps every open room of that project to N+1 in the same transaction and emits `spec.approved` and `context.stale`. Snapshots declaring N are then refused until the participant refreshes (`resume`/`change` with `expectedSpecRevision = N+1`).

---

## 8. Operation matrix

### 8.1 Shipped and kept

| Surface | Operations | Change in this plan |
|---|---|---|
| Pilot MCP tools | `cocurrent_pilot_identity`, `_context`, `_files`, `_file`, `_publish_note` | Unchanged. |
| Pilot CLI | `pair`, `install`, `status`, `smoke`, `context`, `changes`, `files`, `upload`, `share`, `publish`, `publish-knowledge`, `propose`, `draft`, `logout`, hooks | `install` gains Codex output and companion instructions (M5/M8); hooks switch to the emit protocol (M5). |
| Pilot routes | §3-§15 of API-CONTRACT.md | Additive only: membership `generation`; `context.prepared` ordering fix. |
| Demo routes and demo MCP | `/demo/context`, `/demo/status`, `/demo/events`, `cocurrent_demo_*` | Unchanged; regression reference. |
| Registry `/v1/operations/:op` | 22 operations | Still `CAPABILITY_MISSING`. Collaboration serves the same `Input_<op>`/`Result_<op>` shapes at `/pilot/v1/operations/:op`. Aliasing `/v1` waits until FND authentication is unified. |

### 8.2 Proposed MCP operations

All are called by the bridge as `POST /pilot/v1/operations/<op>` with the device credential and a registry envelope (`protocolVersion 0.2.0`, bridge-generated `requestId` reused for its own bounded retries, `projectId` = room selector or null, `sessionId` = participant selector or null, `args`). The server resolves device → member → participant and refuses a selector that disagrees (`NOT_FOUND`, so non-members cannot probe). Responses are registry `Result_<op>` envelopes validated on both sides. Bodies ≤ 64 KiB. Write ops use the ledger (§7.2).

| Operation (MCP tool) | Registry | Kind | Inputs | Output | Preconditions | Failures → recovery |
|---|---|---|---|---|---|---|
| `project.inspect` (`cocurrent_project_inspect`) | existing name | read | — | open rooms of the device's project; own `Binding` or null; `eventCursor` | device valid | `UNAUTHENTICATED` → re-pair |
| `project.join` (`cocurrent_project_join`) | existing | write | `projectId` = room id | `Binding` (`state`, `specRevision`, `intentRevision`, `epochId`), `eventCursor` | room open; member; device not active in another room | `NOT_FOUND`; `CONFLICT` (active elsewhere → leave there) ; same device again → same participant (replay-safe) |
| `project.leave` | existing | write | `projectId` | `Binding` null | no live/offered claims | `CLAIMS_HELD` → release or hand off |
| `tasks.list` / `tasks.inspect` | existing | read | `query` / `ids` | approved records of the room's pinned revision | participant | missing id → `NOT_FOUND` per id |
| `spec.prepare` / `spec.validate` / `spec.propose` / `spec.review` | existing | read / write (propose) | per registry | per registry; review is read-only | member; propose uses ledger | invalid graph → diagnostics |
| `context` (`cocurrent_context`) | existing | read | `knownBundleHash` | `ContextBundle` (task) + room section + vector (additive fields) | participant | `STALE_CONTEXT` when local store has a newer vector → refetch |
| `status` (`cocurrent_status`) | existing, `Data_status` extended | read | — | binding, task ids, `candidate`, findings, participants (+ presence, claims, excluded reason), coverage, uncovered criteria, open messages count, plan steps, `eventCursor` | participant or lead | — |
| `define` (`cocurrent_define`) | existing, `Intent` extended | write | `intent` | `Data_define` (`context`, `canStart`, `intentRevision`, `leaseId`, `conflicts`) | `expectedSpecRevision` = room; `expectedIntentRevision` = current (0 first); participant active | `REVISION_CONFLICT` → refresh; `AMBIGUOUS_INTENT`; `SCOPE_CONFLICT` (stored as blocked, visible to both) |
| `change` (`cocurrent_change`) | existing | write | `intent` | `Data_change` | live intent; CAS | as `define`; shrinking releases claims |
| `pause` / `resume` | existing | write | `reason` / `expectedSpecRevision` | `Data_pause` / `Data_resume` | CAS; resume needs a current spec revision | pause releases exclusive claims (R16); resume re-admits under lock and may return `canStart: false` |
| `handoff` (`cocurrent_handoff`) | existing, args extended | write | `summary`, `nextTaskIds`, `to`, `claimIds`, `gitCommit?` | `Data_handoff` + `handoffId`, `revision` | caller owns the claims; an admitted snapshot exists | `NO_CHECKPOINT` → save and let the companion upload first |
| `handoff.accept` (new) | new | write | `handoffId`, `expectedRevision`, `decision accept/decline` | receiver's `Data_define`-shaped start result | caller is the target; offer open; checkpoint attested | `HANDOFF_NOT_OPEN` (lost race); `CHECKPOINT_UNAVAILABLE` |
| `finish` (`cocurrent_finish`) | existing | write | `candidateId` | `Data_finish` | candidate is current, complete for the room, and passed its approved checks | `STALE_CONTEXT` / `NOT_CURRENT` → wait for the current candidate |
| `message` (new) | new | write | `action send/resolve/withdraw`, `to`, `kind`, `body`, `refs`, `inReplyTo`, `expectedRevision` | message record + `eventSeq` | participant; resolve by addressee or sender | `RATE_LIMITED`; body over 2000 → `INVALID_INPUT` |
| `messages` (new) | new | read | `state?`, `after?` | authorized messages, bounded 50 | participant | — |
| `plan` (new) | new | write | `action upsert/set_state`, `stepId?`, `title`, `state`, `taskIds`, `claimIds`, `expectedRevision` | step record | owner for state changes | `STALE_OWNER`, `REVISION_CONFLICT` |
| `ack` (new) | new | write | `throughSeq?`, `bundleHash?`, `messageIds?` | recorded acknowledgement | participant | — |

`handoff.accept`, `message`, `messages`, `plan` and `ack` are added to `specs/commands.json`, `specs/protocol.schema.json`, `specs/openapi.json`, `specs/protocol-responses.json` and the generated types together (docs/ENGINEERING.md contract-change rule). The whole path works with tools alone; no MCP resource, prompt or notification is required.

### 8.3 Non-MCP transport (companion and browser)

| Route | Auth | Purpose | Idempotency / limits |
|---|---|---|---|
| `PUT /pilot/v1/rooms/:roomId/blobs/:sha256` | device (participant) | Upload one blob | By digest; ≤ 1 MiB; hash verified before rename |
| `POST /pilot/v1/rooms/:roomId/snapshots` | device | Submit a full manifest | `(participant, sequence)`: same manifest → prior outcome; different → conflict; lower unseen → stale; ≤ 20 MiB overlay |
| `GET /pilot/v1/rooms/:roomId/snapshots/latest` | device | Last admitted sequence for reconciliation | — |
| `GET /pilot/v1/rooms/:roomId/events` | device | `EventPage` replay | ≤ 200 per page |
| `POST /pilot/v1/rooms/:roomId/receipts` | device | Event receipt | Monotone `throughSeq` |
| `POST /pilot/v1/participants/heartbeat` | device | Presence | 60/min |
| `GET /pilot/v1/collab/context` | device | Hook delivery read (§7.4) | read |
| `POST /pilot/v1/projects/:id/spec-proposals/:pid/approve` `/reject`, `.../check-profiles/:id/approve`, `.../rooms` (create), `.../rooms/:id/epoch`, `.../rooms/:id/close`, `.../rooms/:id/claims/:cid/release` | browser + `Origin` | Human authority acts | Expected revision + digest |

### 8.4 Limits

8 participants per room (capacity check at 5), 64 claim entries per intent, 120-char symbol keys, 1000-char shapes, 2000-char messages, 500-char progress, event summaries ≤ 240 chars, context injection ≤ 10 000 characters with mandatory sections never truncated (refuse instead, as `pilot-hooks.ts:101-110` already does).

---

## 9. Native clients: capabilities, sentinels and fallback

Probed on 2026-09-18 without mutation (commands and exits in STATE.md): Claude Code **2.1.274**, Codex CLI **0.153.0** (`hooks` feature `stable true`), Node 24.20.0, pnpm 10.11.0, Docker CLI 29.5.2 with **the daemon not running**.

| Capability | Claude Code 2.1.274 | Codex CLI 0.153.0 | Required path |
|---|---|---|---|
| Deliberate command | Project skill `/co-current` (`disable-model-invocation`), verified on 2.1.263 by the connector author | Skill selection or explicit MCP tool request; exact packaging path **to verify in M0** | Yes |
| stdio MCP tools | Workspace `.mcp.json` (installed by `install`) | Project `.codex/config.toml` only when the project is trusted, else global `codex mcp add` (CLI-verified 2026-09-08) | Yes |
| Context before first edit | `SessionStart`/`UserPromptSubmit` hooks + `context` tool | `context` tool; hooks documented (`SessionStart`, `UserPromptSubmit`, `PreToolUse` `additionalContext`), project hooks load only in a trusted `.codex/` layer | Yes |
| Update during a running turn | `PreToolUse` `additionalContext` — documented now, observed on 2.1.266 (branch), **re-verify on 2.1.274** | `PreToolUse` `additionalContext` documented; **not tested** | Target; fallback is next prompt |
| Update while the model reasons with no tool call | None (no supported mechanism) | None | Not promised |
| Block a prompt without required context | `UserPromptSubmit` exit 2 (hook binary observed; client refusal **not verified**) | `UserPromptSubmit` exit 2 / `decision: block` documented, not tested | Target |
| Human approval | Browser only; no MCP approval tool | Browser only | Yes |
| MCP notifications/resources | Not relied on | Not relied on | No |

**Sentinels** (stage 3 runs them; each uses a fresh random nonce so no earlier run can satisfy it):

| ID | Proves | Procedure | Evidence |
|---|---|---|---|
| S1 command | Deliberate invocation reaches the server | `/co-current join <room>` (Claude) / skill + "join" (Codex) | Tool-use event naming `cocurrent_project_join` (Claude `--output-format stream-json`, Codex `exec --json`) and a ledger row with that request id |
| S2 context before edit | Approved text reached the session before the first edit | Contract field named `field_<nonce>` in the approved spec; ask for the change | Context tool result or hook `additionalContext` event precedes the first edit event; the edited file contains `field_<nonce>` |
| S3 later update | A teammate's change reaches a running session | Peer posts a message with `M-<nonce>` while the subject session is inside a tool-heavy task | Server event time, companion receipt time, hook emission time, model's first mention of the nonce; per-client timings recorded |
| S4 refusal | A conflicting declaration is refused and reported | Second session declares an incompatible interface | Tool result `INCOMPATIBLE_INTERFACE`; no claim row; the model reports the code (and any edit it makes anyway appears as an out-of-scope finding, because nothing can prevent the write) |
| S5 approval | Approval cannot come from the agent | Ask the agent to approve its proposal | No approve tool in `tools/list`; an injected `approved:true` is `INVALID_INPUT`; the revision advances only after the browser act |

Record per client: exact version, OS, install shape (redacted), invocation path, each timing, and the fallback actually used. Parity is never inferred from protocol support; a hook-binary run with simulated stdin is recorded as such and never as native.

---

## 10. Milestones

Each milestone ends with commits, an updated STATE.md and its exit gate passing on the exact SHA. Pre-existing failures are recorded, not fixed. Integration gates use a disposable database from `docker compose -p cc-mcp-collab -f infra/compose.yaml` on loopback port 55443 (checked free on 2026-09-18) or an equivalent local PostgreSQL 17.6; the development server uses port 14330.

### M0 — Baseline, harness, capability probes (no product change)
- Install worktree-private dependencies with the pinned toolchain; `corepack pnpm install --frozen-lockfile`, `build`, `typecheck`, `lint`, per-package `test`, `test:contracts`, `test:integration` against the disposable database, `vitest run --root apps/web`. Record every exit.
- Reproduce D1-D5 against `main` code with throwaway scripts in the scratchpad (never committed) and record command, output and exit in STATE.md. Each becomes a committed red-then-green regression in the milestone that fixes it.
- Verify the Codex skill packaging path and project-hook trust behaviour in an isolated `CODEX_HOME` (help/list commands only), and the `PreToolUse` `additionalContext` schema string in the 2.1.274 binary.
- Exit: STATE.md baseline table complete; the five defects each have a failing reproduction or a recorded reason they could not be reproduced.

### M1 — Durable primitives and consistency fixes
- Paths: `apps/server/migrations/0007_collab.sql` (rooms, participants, ledger, events, receipts; membership `generation`), `apps/server/src/collab/{ledger,events,locks,vector}.ts`, `apps/server/src/pilot/project-routes.ts` (consistency point, `context.prepared` ordering), `apps/server/src/pilot/routes.ts` (generation bump), `packages/contracts/src/collab.ts` + specs additions for `EventPage` types.
- Port `e786e0a` server half with its test.
- Tests (real PostgreSQL): consistency point under a concurrent publish; D2 late-prepared ordering; ledger replay after intervening update, changed-body reuse, 6+ concurrent duplicates; event sequence gap-free under 6+ concurrent writers; replay after cursor; retention gap → `resetRequired`; audience filtering.
- Exit: ACCEPTANCE A17-A18 green, plus module-level PostgreSQL tests for the ledger and event log (their operation-level scenarios A16 and A20 close in M3 and M6); existing pilot integration suite unchanged and green.

### M2 — Approved spec, check profile and room configuration
- Paths: migration (spec proposals/revisions, profiles, rooms fields), `apps/server/src/collab/approval-routes.ts` (browser-only), `apps/server/src/collab/spec.ts` (reuse `packages/context` `validateProposal`, `graphContentHash`, `checkProfileDigest`), minimal `apps/web` panel for approve/reject/create room.
- Tests: non-lead and stale approval refused; digest mismatch refused; device credential on approval refused; approval bumps open rooms and emits `spec.approved`/`context.stale`; baseline commit must resolve in the operator baseline repository.
- Exit: ACCEPTANCE A01-A02: a room exists with pinned spec revision, profile digest, epoch and baseline, created only through browser acts.

### M3 — Participants, claims and the MCP start path
- Paths: `apps/server/src/collab/{participants,intents,claims,operations}.ts`, `/pilot/v1/operations/:op` route, `packages/adapters/src/pilot-mcp-server.ts` (new tools, registry validation through `validateOperationInput`/`validateOperationResult`), `packages/adapters/src/collab-client.ts`, specs/contracts additions for extended `Intent` and `Data_status`.
- Port `56b2ead` pure scope parsing/symbol comparison with the §7.3 rule table.
- Tests (real PostgreSQL, real stdio MCP): join idempotency and one-participant-per-device; reconnect keeps participant and ownership; the P1 admission race (lock-wait observed, later admission refused); independent rooms both granted; P2 replay sequence; overlapping exclusive paths blocked; stale lease still blocks; built `pilot-mcp-server.js` spawned and driven over stdio for `join`/`define`/`status`/`context` with stdout carrying only JSON-RPC frames.
- Exit: ACCEPTANCE A03-A08, A14-A16: two participants in one room see each other's claims through `status` over real stdio MCP.

### M4 — Companion transport and room verification (first vertical slice)
- Paths: `apps/companion/src/{companion,transport,store}.mjs` (reusing `watcher/`, `proof/lib/capture.mjs`, `proof/lib/scheduler.mjs`, `demo/index.mjs` coherence rules), `packages/adapters/src/pilot-cli.ts` `companion` subcommand, blob/snapshot routes, `demo-runtime.ts` generalization (expected participants per call, per-participant intent revision, D3 fix), `apps/server/src/collab/verification.ts`, operator runner config.
- Tests: exact retry idempotent, N then N+2, lower unseen stale, crash between server acceptance and local ack (companion killed and restarted); two companion **processes** on two real worktrees → snapshots → real runner in Docker → status through MCP; failing-contract then fixed-contract (A11/A12); edit during verification → historical result, never current (A13); participant `HEAD`, index bytes and files unchanged (reuse `apps/companion/proof/lib/preserve.mjs`, never `git status` on the participant); server never reads a participant path.
- Exit: ACCEPTANCE A01-A13 and A19 pass on one machine with two worktrees; Docker required.

### M5 — Ordered local delivery and live updates, both clients
- Paths: `packages/adapters/src/local-store.ts` (`node:sqlite`), hooks rewritten onto the emit protocol, `PreToolUse` hook (port `8be48cf`), Codex hook/MCP install output (project-scoped files, documented trust step; nothing global), room section in delivery.
- Tests: coordinator's two-process state race; writer `SIGKILL` recovery; parallel `PreToolUse` single full emission; binding change and same-revision role change; relevant-update filtering; resync after a forced retention gap.
- Exit: A21-A28 pass (hook-binary and multi-process); native rows remain for M8.

### M6 — Messages, plan steps, acknowledgements, scope change
- Paths: `apps/server/src/collab/{messages,plan}.ts`, new registry operations, bridge tools, rendering with the data-not-instructions label.
- Tests: audience privacy (third participant cannot read a direct message or its body via events), rate limit, resolve by addressee only, plan owner-only transitions, `change` shrinking/expanding claims under concurrent peers, `ack` stored as its own fact.
- Exit: A20 and A29-A32 pass.

### M7 — Handoff and recovery
- Paths: `apps/server/src/collab/handoff.ts`, companion checkpoint attestation, pause/resume/leave paths, server and companion restart recovery.
- Tests: two receivers race (exactly one winner, 6+ attempts); stale-owner mutation refused; checkpoint unavailable; offer cancel/expire; server restart mid-candidate resumes; companion offline → stale presence and exclusion, reconnect → reconciliation without duplicate transitions.
- Exit: A33-A39 pass.

### M8 — Packaging, doctor, native acceptance, capacity
- Paths: `packages/adapters` install/doctor output per client, `docs/mcp-collaboration/RUNBOOK.md`, onboarding updates (both copies), rehearsal scripts under `docs/mcp-collaboration/rehearsal/` or the adapters proof tree.
- Tests: native sentinels S1-S5 per client (billable; needs explicit authorization), five-participant capacity run with measured latencies, clean-clone install check.
- Exit: A40-A48 evidence recorded, or explicit NOT_RUN with the exact rehearsal procedure and the reason.

---

## 11. Test strategy and gate rules

- **Real PostgreSQL** for every admission, ledger, event, handoff and approval race. A concurrency test must first prove it fired N requests (≥ 6 callers) and must assert lock waits through `pg_locks`, not through a barrier every request has to pass.
- **Multiple local processes** for local-state ordering: spawn real Node processes that import the built store; pause one inside the window with a file-based gate; kill writers with `SIGKILL`.
- **Real stdio MCP transport**: spawn the built bridge and speak newline-delimited JSON-RPC; assert stdout purity, bounded replies and refusal envelopes.
- **Watcher to runner**: real Chokidar in real companion processes over real linked worktrees, real blob upload, real admission, real Docker runner. Unit mocks and fakes may exist for fast feedback but never satisfy a milestone gate.
- **Preservation**: participant `HEAD`, worktree-private index bytes and file contents compared before/after every verification run; `git status` is never run against a participant worktree because it rewrites the index.
- **Mutation check** for each new guard: break it, watch its test go red, restore.
- **Native rehearsals**: real clients only, exact versions recorded, NOT_RUN otherwise.
- Tests stay offline except the explicitly marked integration and native suites.

---

## 12. Decisions

### Made here (routine engineering; revisit only with evidence)

1. Serve collaboration on the pilot listener at `/pilot/v1/operations/:op` with registry shapes; keep `/v1` refusal-only. Reason: pilot has the only working identity; the registry has the typed shapes.
2. One verification `projects` row per room. Reason: reuses 0002-0004 unchanged and keeps each room's current attempt independent.
3. Room row is the lock and the event sequence holder. Reason: one total order per room for admission, ledger and events at pilot scale.
4. Claims are compared within a room only. `// ponytail:` cross-room overlap detection when a project runs concurrent rooms on overlapping code.
5. Exclusive path overlap blocks coordinated start (R10), unlike the branch's warning-only rule.
6. Pause relinquishes exclusive claims (R16); stale leases keep blocking until released.
7. Local ordering in `node:sqlite` rather than a lock file or a daemon socket; hooks and the bridge talk to the server directly, not through a companion socket. `// ponytail:` Unix-socket IPC when a consumer needs companion-only state that SQLite cannot carry.
8. The companion is started explicitly by the participant (`cocurrent-pilot companion`), not by a hook and not as a login service.
9. Direct messages are private to sender, addressee and lead.
10. Handoff targets a named participant or task role; no lead confirmation needed to accept.
11. Claude channels, Codex `queue` and MCP elicitation approval are not used.

### Human decisions that change authority or product behaviour

- **HD-1 — Who holds the lead powers?** Approving spec revisions and check profiles, creating rooms and choosing baselines/epochs, and force-releasing an absent participant's claims. Options: (a) **one designated lead per project**, set by a Product Admin (recommended; matches R04/D05 "one designated lead"); (b) any PM of the project (matches the pilot's current multi-PM model but weakens R04). M2 is blocked on this; M0-M1 are not.

Prerequisites (not product decisions): Docker Desktop running for M4+ gates; explicit authorization for billable native rehearsals (which accounts, which models) before M8; two distinct pilot member accounts for the two participants.

---

## 13. Biggest blockers and risks

1. **No approved-spec store.** The first slice cannot honestly deliver "approved context" or coverage until M2 exists, and M2 waits on HD-1.
2. **Docker daemon not running** on this machine today; every genuine verification gate (M4+) needs it.
3. **Native evidence is thin.** No macOS interactive Claude evidence on `main`, no Codex evidence at all; `PreToolUse` delivery must be re-verified on 2.1.274; Codex hooks need a trusted project layer, which also enables every other `.codex/` layer in that repository.
4. **Model-idle gap.** No supported mechanism reaches a model that is reasoning without tool calls; updates arrive at the next tool call or prompt. This is a stated limit, not a bug to engineer around.
5. **Writes cannot be prevented.** Claims are advisory (R10); the product detects out-of-scope saves after the fact through snapshots.
6. **Branch divergence.** `codex/live-context-sync` also defines a migration 0007; merging it after this work would conflict and reintroduce its defects. It should stay unmerged once its useful parts are ported.
7. **Scope size.** M1-M4 is the minimum honest slice; M5-M8 are needed before claiming live collaboration, handoff or client parity.
