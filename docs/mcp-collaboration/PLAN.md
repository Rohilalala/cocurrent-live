# MCP collaboration: source-backed implementation plan

Planning document. No application source was changed to produce it.
Source: branch `codex/mcp-collaboration`, base `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` (equal to the fetched `origin/main`).
Companion files: [ACCEPTANCE.md](ACCEPTANCE.md) (numbered scenarios) and [STATE.md](STATE.md) (actual Git state, commands, exits, open decisions).

Governing rules: [PRODUCT-RULES.md](../PRODUCT-RULES.md), [CONTRACTS.md](../CONTRACTS.md), [SNAPSHOTS.md](../SNAPSHOTS.md), [VERIFICATION.md](../VERIFICATION.md), [INTENT-LIFECYCLE.md](../INTENT-LIFECYCLE.md), [DECISIONS.md](../DECISIONS.md), [demo-platform/API-CONTRACT.md](../demo-platform/API-CONTRACT.md). Where this plan and a rule disagree, the rule wins and this plan is wrong.

| Revision | Commit | What changed |
|---|---|---|
| R0 | `5cb4544` | Stage 1 plan. |
| R1 | this revision | Architecture review corrections (design only, nothing executed): output serialization covering stdout (§7.4); transport receipt separated from per-native-session delivery and acknowledgement (§7.5-7.6); handoff checkpoint availability separated from receiver readiness, with content digests (§7.8); expected participation separated from assembly availability (§7.10); atomic rejection of scope changes that preserves effective ownership (§7.3); approval authority split into established rules and genuinely open decisions (§7.11, §12). |

---

## 1. Summary

**What exists today (traced through code, not docs).** Two working halves that do not know about each other, plus a refusal-only registry:

1. **Pilot surface `/pilot/v1`** ([apps/server/src/pilot/](../../apps/server/src/pilot/routes.ts)): real users, organizations, projects, PM/member authority, task roles, per-workspace device pairing and credentials, PM-published knowledge/notes/files, proposals with browser-only review, a deterministic role-filtered context bundle, and observed session activity. Claude Code hooks deliver it per prompt; a 5-tool stdio MCP bridge reads it. Integration-tested against the real backend on 2026-09-07; never demonstrated in a real `claude` session on `main`.
2. **Demo verification** ([apps/server/src/demo-runtime.ts](../../apps/server/src/demo-runtime.ts) + [demo/service/start.mjs](../../demo/service/start.mjs)): snapshot admission, candidate identity, attempt ordinals, dispatch preparation, a real Docker runner with private Git assembly, stored results, current/stale/historical status. It runs from a **trusted bootstrap file** naming exactly two sessions, reads both worktrees **from inside the server process**, and authenticates everything with one shared local token.
3. **`/v1/operations/*`** ([apps/server/src/server.ts:81-160](../../apps/server/src/server.ts)) validates the 22 catalogued operations and answers `CAPABILITY_MISSING` for every one. `/v1/snapshots`, `/v1/sessions/heartbeat` and `/v1/events` answer 501.

Nothing links a pilot member/device to a verification session. There is no shared work session, no scope claim on `main`, no durable event log, no per-worktree companion process, no blob upload, no approved-spec store (approval exists only as a bootstrap file), no messages, plan steps or handoff, and no Codex live delivery.

**Architecture decision.** One collaboration module inside `apps/server`, served on the existing pilot listener, using pilot device credentials for participant identity. Operations reuse the registry names and wire schemas in `specs/commands.json`/`specs/protocol.schema.json` and are served at `POST /pilot/v1/operations/:operation`. Each shared work session ("room") owns its own verification `projects` row, so the existing attempt/dispatch/snapshot tables are reused unchanged. Every room mutation serializes on the room row and writes a request-ledger entry and ordered events in the same transaction. A per-worktree companion process captures and uploads saved source, pulls events and heartbeats. Hooks and the MCP bridge stay thin; context output to each native session is serialized by a per-session output lease that covers the write to stdout.

**Milestones.** M0 baseline and probes → M1 durable primitives and consistency fixes → M2 approved spec/profile store → M3 participants, claims and the MCP start path → M4 companion transport and room verification (**first vertical slice complete**) → M5 ordered per-session delivery and live updates for both clients → M6 messages, plan steps, acknowledgements and scope change → M7 handoff and recovery → M8 packaging, doctor and native acceptance. Work that depends on an open human decision is listed per milestone (§10) and in §12; M0 and M1 depend on none.

---

## 2. Source inventory and gaps

### 2.1 Workflow trace

Legend: **impl** = code exists and is unit-tested; **integ** = exercised against the real server and PostgreSQL; **native** = observed in a real Claude Code or Codex session; **—** = missing.

| Workflow | Where it lives | impl | integ | native | Gap for this workstream |
|---|---|---|---|---|---|
| Device pairing, one credential per workspace binding | `pilot/routes.ts:674-1060`, `packages/adapters/src/pilot-cli.ts:130-235`, `pilot-client.ts:210-295` | yes | yes (evidence rows 1-2, 28) | — | Reuse as participant identity. |
| Knowledge/notes/files context, role-filtered, hashed | `pilot/context.ts`, `pilot/project-routes.ts:590-639` | yes | yes (rows 17-18) | — | Read is not one consistency point (D1). Not approved spec. |
| Claude hooks SessionStart / UserPromptSubmit / SessionEnd | `pilot-cli.ts:397-550`, `pilot-hooks.ts` | yes | hook binary only (rows 20-27, 31) | — on `main` | Lost-update state and unguarded output (D4); no during-turn checkpoint on `main`. |
| MCP bridge (identity, context, files, file, publish_note) | `packages/adapters/src/pilot-mcp-server.ts:84-133` | yes | via CLI paths | — | No collaboration tools. |
| Observed session activity / recency | `project-routes.ts:642-890`, migration 0005 `pilot_session_activity` | yes | yes (row 24) | — | Prepared hash ordered by arrival (D2). Not linked to any work session. |
| Pilot proposals (review/publish browser-only) | `pilot/proposal-routes.ts`, migration 0006 | yes | yes (`test/pilot-proposals.integration.ts`) | — | Writes a note, never an approved spec. |
| Approved spec store and lead approval | only `demo/service/start.mjs:62-110` bootstrap `approval.json` | bootstrap only | demo only | — | **Missing**: no `spec_proposals`/`spec_revisions`/`approvals` tables despite docs/DATA-MODEL.md. |
| Declared intent, scope claim, admission | `packages/contracts/src/boundaries.ts:284-400` (`decideCanStart`), `DefineGateway` (`define-gateway.ts`) | pure logic only | — | — | **Missing** on `main`; branch version has two admission/replay defects (§2.4). `DefineGateway` has no transport. |
| Shared work session / room | — | — | — | — | **Missing.** |
| Saved-file observation and capture | `apps/companion/watcher/`, `proof/lib/capture.mjs`, `proof/lib/scheduler.mjs`, `demo/index.mjs` | yes | inside `demo/service` only | — | Runs **in the server process** against local paths; no companion process, no durable local state. |
| Snapshot and blob transport | — | — | — | — | **Missing**: server reads `blobsDir` on its own disk; `/v1/snapshots` is 501. |
| Snapshot admission | `demo-runtime.ts:349-501` | yes | yes (`test/demo-runtime.integration.ts`) | — | Exact retry refused (D3); participants fixed at construction (`:320`). |
| Candidate, attempt ordinal, dispatch | `demo-runtime.ts:569-641`, `attempts.ts`, `dispatch.ts`, migrations 0002-0003 | yes | yes | — | Reusable per room; needs an expected/included/excluded selection record. |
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
| D2 | A delayed older `context.prepared` overwrites the newer prepared hash. | `ON CONFLICT ... prepared_bundle_hash = COALESCE(EXCLUDED..., existing)` (`project-routes.ts:838-848`): the latest arrival wins, not the latest issue. | M1: accept a prepared report only when its (vector, fence) is newer than the stored one (§7.4 step 9). |
| D3 | An exact snapshot retry is refused as `SEQUENCE_NOT_MONOTONIC` instead of returning the prior outcome. | Sequence check precedes the idempotency check (`demo-runtime.ts:444-461`); docs/SNAPSHOTS.md requires an idempotent ack. | M4: look up `(session, sequence)` first; same manifest → prior result, different manifest → conflict, lower unseen → stale. |
| D4 | Session delivery state is read-choose-rename across hook processes (lost update), and output is written before any ordering guard. | `writeSessionState` (`pilot-client.ts:429-439`); `commandHookUserPromptSubmit` writes stdout at `pilot-cli.ts:500` before persisting. | M5: per-session output lease covering compare, stdout write and commit (§7.4). |
| D5 | Verification events live in an in-memory emitter; a reconnect loses them and nothing can replay. | `demo-server.ts:196-240`. | M1: durable per-room event log with cursor replay and resync. |

Baseline failures that are **not** this workstream's to fix are listed in STATE.md (`validate_pack` "website" guide, 108-file `format:check`, the non-portable runner test).

### 2.4 Prior work: `codex/live-context-sync` @ `d581c0f`

Read-only review (`git diff a31d8bb..d581c0f`, 24 files, +4633/-53). It is **not** merged and is **not** a base. Reuse is by selective port, each behind a regression that fails first.

| Commit | Content | Verdict |
|---|---|---|
| `e786e0a` | One consistency point for a context read; late refresh cannot roll state back | **Port the server half in M1** with its integration test (`pilot-context-consistency.integration.ts`). The client half is replaced by §7.4 because it still has the cross-process lost update (coordinator P1). |
| `56b2ead` | `pilot_work_intents`, `parseDeclaredScope`, `compareScope`, `decideCoordinatedStart`, MCP `declare_intent` | **Port the pure scope parsing and symbol comparison in M3**, not the storage or routes. Defects to fix: (a) admission compares uncommitted rows in separate transactions, so incompatible declarations both start (coordinator P1); (b) the live row keeps only the last request id and `expectedRevision` is optional, so an old retry restores superseded intent (coordinator P2); (c) path overlap is only a warning, contradicting R10 and INTENT-LIFECYCLE ("overlap requires explicit resolution before canStart"). Migration `0007_pilot_work_intents.sql` is **not** reused; this branch's own 0007 supersedes it, so the old branch must never be merged afterwards. |
| `8be48cf` | `PreToolUse` during-turn checkpoint and the two-session rehearsal script | **Port in M5** behind the §7.4 output lease (the branch emits text before its ordering guard at its `pilot-cli.ts:532/632`). Re-verify `additionalContext` on the installed 2.1.274; the current official hook reference lists it for `PreToolUse`. |
| `fe3dbad`, `d581c0f` | `changes` names its comparison state; truncated-state recovery test | Port the test idea into the session store's crash-recovery test (M5). |

The coordinator's reproduction fixtures in `.cocurrent-local/coordinator-context-d581/` were read for their schedules only. They must not be copied, imported or pointed at another worktree's database.

---

## 3. Revision, identity and cursor domains

These never substitute for one another. Every response that carries more than one names each field separately.

| Name | Owner and storage | Advances when | Used for | Never used for |
|---|---|---|---|---|
| `contextRevision` | `pilot_projects.context_revision` | Knowledge import, note publish, file share, proposal publish | Pilot knowledge freshness | Approval, verification identity |
| Knowledge revision | `pilot_knowledge_revisions.revision` | Knowledge import | `expectedKnowledgeRevision` CAS | Approved graph |
| `specRevision` | `collab_spec_revisions.revision` per pilot project | Designated-lead approval of a proposal digest | Approved task context, snapshot admission, candidate identity | Pilot knowledge |
| `memberGeneration` | new `pilot_memberships.generation` column | Role or authority change | Ordering context deliveries at an unchanged `contextRevision` | Authorization (always re-resolved) |
| Participant `generation` | `collab_participants.generation` | Rejoin after leave, device re-pair | Binding identity; a mismatch discards local session state | Ordering within one binding |
| Effective `intentRevision` | `collab_intents.revision` per participant | An **admitted** `define`/`change`/`resume`/transfer | CAS on the participant's effective declaration | Room-wide ordering; a rejected request never moves it |
| Room `revision` | `collab_rooms.revision` | Any committed room mutation that changes effective state | Delivery vector component | Event cursor |
| Event `sequence` | `collab_rooms.last_event_seq` | Each emitted event | Replay, resync, cursors below | Content version |
| **Transport cursor** | `collab_transport_receipts` (participant) + companion `transport.sqlite` | Companion persisted events through N locally | Companion health and "machine holds events" display | Choosing what a native session is shown |
| **Session output cursor** | `collab_session_outputs` + session store (per native session) | A committed output to that native session included relevant events through N | Selecting the next relevant updates for that session | Any other session |
| **Acknowledgement cursor** | `collab_acks` (per native session when known, else participant) | Agent called `ack` | Displaying "agent asserted it saw N" | Proof of understanding; selection |
| Output `fence` | session store `output_seq` | Every committed output to that native session | Ordering prepared reports; rejecting zombie reports | Content version |
| Source identity | `session_snapshots (project_id, session_id, sequence, manifest_hash)` | Each admitted capture | Candidate selection, handoff checkpoints | Intent |
| Scope digest | computed, `collab_handoffs.checkpoint_scope_digest` | — | Handoff readiness comparison (§7.8) | Candidate identity |
| Candidate digest / attempt ordinal | `attempts`, `project_attempt_cursor` (0002) | New selection / each dispatch | Evidence identity and clearing order | Wall clock |
| `epochId` + `baseCommit` | `collab_rooms`, mirrored into `projects.epoch_id` | Baseline transition | Snapshot admission, scope digest | Branch names |
| Profile digest + image identity | `collab_check_profiles` | Profile approval | Candidate identity | Participant scripts |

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
    TS[(transport.sqlite: sequence reservations, event inbox, transport cursor)]
    SS[(sessions/key.sqlite per native session: output lease, fence, vector, output cursor)]
    WT[Saved worktree files]
    H --> SK --> BR
    H --> HK
    HK --> SS
    BR --> SS
    CP --> TS
    WT -->|Chokidar + 30s reconciliation| CP
  end
  subgraph "Shared host, loopback + forward"
    API[apps/server pilot listener: /pilot/v1 + /pilot/v1/operations/:op]
    PG[(PostgreSQL: pilot_*, collab_*, projects, attempts, runner_jobs, session_snapshots, attempt_results)]
    BS[(Room-scoped blob store)]
    SCH[Per-room scheduler, one runner job on the host]
    RUN[Runner: private Git assembly + constrained container]
    WEB[Human authority surface, per HD-D]
  end
  BR -->|device credential| API
  HK -->|device credential| API
  CP -->|device credential: blobs, snapshots, events, heartbeat| API
  WEB --> API
  API --> PG
  API --> BS
  PG --> SCH --> RUN
  BS --> RUN
  RUN -->|process facts| API
```

| Component | Owns | Does not own |
|---|---|---|
| Server collaboration module (`apps/server/src/collab/`) | Membership resolution, rooms, participants, intents and claims, ledger, events, cursors, messages, plan steps, handoffs, spec/profile approval records, room verification composition | Any worktree, any model call, any native credential |
| Pilot surface (existing) | Users, devices, pairing, knowledge/notes/files, browser sessions | Collaboration state (it only gains a `generation` column and the D2 fix) |
| Verification core (existing `demo-runtime.ts`, `attempts.ts`, `dispatch.ts`, `service.ts`, runner) | Admission, candidate identity, dispatch, execution, results, currency | Participant expectation policy (moves to the room, §7.10) |
| Companion process (`apps/companion/src/`) | Watching one bound worktree, full-overlay capture, blob upload, sequence reservation, heartbeat, event pull, transport receipts, `transport.sqlite`, checkpoint materialization into a new directory | Authorization, approvals, context rendering, per-session delivery |
| MCP bridge (`pilot-mcp-server.ts`) | Tool schemas, request ids, bounded retries, rendering server answers; takes a session's output lease only when given that session's `sessionKey` | Durable state beyond the session store |
| Hooks (`pilot-cli.ts hook …`) | Per-session context output under the output lease | Blocking tools, interpreting prompts or transcripts |
| Human authority surface | Acts reserved to people (§7.11) | Participant work |

Trust boundaries are unchanged from docs/SYSTEM-DESIGN.md: the server re-resolves identity and membership on every request; bodies carry selectors only; approval never comes from a device credential or a model-supplied field; runner input comes only from server-resolved jobs.

**Deliberately not built:** a model API call, a hidden reasoning service, transcript scraping, provider-account switching, an autonomous harness, a collaborative IDE, remote agent control, forced interruption, Claude Code *channels* (research preview behind `--dangerously-load-development-channels`; it wakes an idle session with outside events), and Codex `codex queue` injection. Both would turn server events into model turns the human did not start.

---

## 5. Identity model and migration from existing IDs

Four things that must stay distinct:

| Concept | Record | Identity | Lifetime | Carries authority? |
|---|---|---|---|---|
| **Shared work session ("room")** | `collab_rooms` | `ws.<uuid>`; also the TEXT id of its own `projects` row | Created and closed per HD-B | Pins baseline, spec revision and profile |
| **Participant binding** | `collab_participants` | `pt.<uuid>`; also its `session_snapshots.session_id` | Join → finish/leave; survives reconnects, restarts and new native sessions | Owns effective intents, claims, plan steps, snapshots |
| **Native session attachment** | `collab_native_sessions` | `(participant, sessionKey)` where `sessionKey` is the existing hashed hook key, or a hashed Codex `session_id` | Per native client session; many per participant over time | None; owns only its own delivery cursor and output fence |
| **Transport connection** | not stored | MCP bridge / hook / companion process | One process lifetime | None |

Rules:
- A participant is resolved from the **device credential** plus the room. `join` for an existing non-left `(room, device)` returns that participant unchanged; reconnecting, restarting the client or opening a second native session never creates a second participant or moves ownership.
- One non-left participant per device across all rooms (a device is one paired workspace = one writer per tracked worktree). Joining another room requires leaving the first (§7.10 leave rules).
- Native sessions attach through hook events that already carry `sessionKey`; attachment is observation plus per-session delivery state only.

Migration strategy (additive, no renames):
- Keep `pilot_sessions` (browser), `pilot_session_activity.session_key` (native observation) and `session_snapshots.session_id` (verification participant) exactly as they are. The participant's `pt.<uuid>` becomes the `session_id` of its snapshots; the room's `ws.<uuid>` becomes the `projects.id` of its verification scope. Both match the existing `^[a-zA-Z][a-zA-Z0-9._-]{0,95}$` checks, so migrations 0001-0004 are reused without change.
- Registry-shaped outputs (`Binding.projectId`, `Binding.sessionId`, `Binding.deviceId`) use these prefixed text forms (`dev.<uuid>` for devices) because bare UUIDs can begin with a digit and fail the registry pattern.
- `pilot_session_activity` gains nothing; `collab_native_sessions` references it by `(device_id, session_key)`.
- `/demo/*` and the trusted-bootstrap service stay untouched; they remain the regression reference for the verification core.

---

## 6. Data model

Append-only migrations starting at `apps/server/migrations/0007_collab.sql` (split per milestone as needed; never edit an applied file). All tables reference pilot UUID rows and are project-scoped.

| Table | Key columns | Invariants |
|---|---|---|
| `collab_project_leads` | `pilot_project_id` PK, `lead_user_id`, `appointed_by`, `appointed_at`, `revision` | Exactly one designated lead per project (R04). How a row is created is HD-A; tests seed it as a labelled fixture. |
| `collab_spec_proposals` | `id`, `pilot_project_id`, `base_revision`, `graph jsonb`, `graph_hash`, `submitted_by_member`, `submitted_via`, `state pending/approved/rejected/superseded`, `request_id` | Content immutable; approval binds `graph_hash` + `base_revision`. |
| `collab_spec_revisions` | `(pilot_project_id, revision)`, `graph jsonb`, `graph_hash`, `proposal_id`, `approved_by_user`, `approval_surface`, `approved_at` | Append-only; inserted only by the designated lead's approval act; revision = previous + 1 under the project lead row lock. |
| `collab_check_profiles` | `id`, `pilot_project_id`, `profile jsonb`, `profile_digest`, `image_identity`, `state proposed/approved/retired`, `approved_by_user` | Digest recomputed from content on every read (docs/CONTRACTS.md). Approved only by the designated lead (§7.11). |
| `collab_rooms` | `id uuid`, `project_id text unique → projects(id)`, `pilot_project_id`, `title`, `epoch_id`, `base_commit`, `spec_revision`, `profile_id`, `state open/closed`, `revision`, `last_event_seq`, `created_by`, `configured_by` | The **lock row** for every room mutation. |
| `collab_participants` | `id uuid` (`pt.<uuid>`), `room_id`, `member_id`, `device_id`, `generation`, `state active/paused/finished/left`, `joined_at`, `ended_at`, `last_heartbeat_at`, `companion_version`, `worktree_ref` (companion-generated opaque id, never a path) | Partial unique `(device_id) WHERE state NOT IN ('finished','left')`; partial unique `(room_id, member_id)` likewise. |
| `collab_native_sessions` | `(participant_id, session_key)`, `client`, `first_seen_at`, `last_seen_at`, `ended_at` | Observation only. |
| `collab_intents` | `participant_id` PK (the **effective** declaration), `revision`, `task_ids`, `requirement_ids`, `summary`, `expected_spec_revision`, `phase planning/implementing/verifying/paused/handed_off/finished`, `progress` (≤ 500 chars) | Changes only when a request is admitted; CAS on `revision`. |
| `collab_intent_requests` | `id`, `participant_id`, `request_id`, `kind define/change/resume/transfer`, `requested jsonb`, `outcome admitted/rejected`, `conflicts jsonb`, `based_on_revision`, `resulting_revision` (null when rejected), `created_at` | Append-only record of every declaration attempt. Rejected rows are **proposals, never ownership**. |
| `collab_claims` | `id`, `room_id`, `owner_participant_id`, `kind path/contract/symbol`, `value`, `mode exclusive/shared`, `shape` (symbols), `state live/offered/released`, `revision`, `granted_by_request`, `granted_at`, `released_at`, `release_reason` | Only admitted requests create, change or release claims. At most one live exclusive claim covering any path in a room is enforced by the admission transaction. |
| `collab_request_ledger` | `(actor_device_id, operation, request_id)`, `body_hash`, `response jsonb`, `resulting_room_revision`, `created_at`, `expires_at` | Retained 7 days; same key + different `body_hash` → `REQUEST_ID_REUSED`. |
| `collab_events` | `(room_id, seq)`, `type`, `audience all/participants/lead`, `audience_participant_ids uuid[]`, `subject_ref`, `revision`, `summary` (≤ 240, no source/bodies), `payload jsonb` (ids and revisions only), `created_at` | `seq` allocated from `collab_rooms.last_event_seq` in the mutating transaction; retention 7 days or 10 000 per room. |
| `collab_transport_receipts` | `participant_id` PK, `through_seq`, `recorded_at` | Monotone; never read for session delivery. |
| `collab_session_outputs` | `(participant_id, session_key)` PK, `fence`, `vector jsonb`, `bundle_hash`, `through_seq`, `output_kind full/receipt/reset`, `recorded_at` | Upsert only when `(vector, fence)` is newer than stored (§7.4 step 9). |
| `collab_acks` | `id`, `participant_id`, `session_key` (nullable), `through_seq`, `bundle_hash`, `message_ids`, `recorded_at` | Append-only assertions by the agent. |
| `collab_messages` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role` / room, `kind question/info/request_change/blocker`, `body` (≤ 2000), `refs jsonb`, `in_reply_to`, `state open/answered/resolved/withdrawn`, `revision` | Body readable only by sender, addressee(s) and the designated lead; events carry ids only. |
| `collab_plan_steps` | `id`, `room_id`, `title`, `owner_participant_id`, `task_ids`, `claim_ids`, `state todo/doing/blocked/done`, `ordinal`, `revision` | Only the owner changes state; ownership moves only by handoff. |
| `collab_handoffs` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role`, `claim_ids`, `scope_paths`, `plan_step_ids`, `summary`, `checkpoint_sequence`, `checkpoint_manifest_hash`, `checkpoint_scope_digest`, `checkpoint_base_commit`, `checkpoint_epoch_id`, `git_commit` (informational), `state offered/accepted/declined/cancelled/expired/superseded`, `revision`, `accepted_by`, `receiver_sequence`, `receiver_manifest_hash` | Exactly one terminal transition; accept is compare-and-set on `revision` and readiness (§7.8). |
| `collab_candidate_selections` | `attempt_id` PK → `attempts`, `room_id`, `expected jsonb` (participant ids), `included jsonb` (participant, sequence, manifestHash), `excluded jsonb` (participant, reason), `transfers jsonb` | Written in the same transaction as the attempt (via `allocateWithin`); drives the room verdict (§7.10). |
| `pilot_memberships.generation` (ALTER, additive) | `integer not null default 1` | Bumped by the member PATCH route (`pilot/routes.ts:430-530`) whenever `task_role` or `authority` changes. |

Blobs live in `COCURRENT_COLLAB_DATA_DIR/<room project id>/blobs/<sha256>` (0700), written with exclusive create then rename, verified on reuse (same rules as `apps/companion/demo/index.mjs`). Blobs referenced by an open handoff checkpoint or by a candidate's selection are retained; garbage collection never removes a referenced blob.

Local state (all under `<pilot home>/state/<binding digest>/`, 0700, never in a worktree or Git directory):
- `transport.sqlite` — companion only: reserved/sent snapshot sequences with exact manifests, event inbox cache, transport cursor. WAL mode.
- `sessions/<sessionKey digest>.sqlite` — one file per native session: the output lease (§7.4), `output_seq` fence, last output vector/hash/kind, session output cursor, binding identity. One file per session so a slow session never blocks another.

---

## 7. Transactions and state transitions

### 7.1 Lock order

Every collaboration mutation opens one transaction and takes, in this order: (1) `collab_rooms` row `FOR UPDATE`; (2) the caller's `collab_participants` row; (3) any other participant rows in ascending id; (4) claim, message, plan or handoff rows. Spec approval that updates several rooms first locks the `collab_project_leads` row, then the rooms in ascending id. Nothing takes a pilot table lock inside a room transaction, except reading membership with `FOR SHARE` where authority is decided.
`// ponytail: one lock per room; switch to per-claim advisory ranges only if a room ever exceeds the pilot's 5-8 participants.`

### 7.2 Request ledger (fixes coordinator P2)

1. Canonical body hash = `canonicalHash` of the validated `Input_<op>` without transport auth (docs/CONTRACTS.md).
2. Inside the room transaction, after the room lock: `SELECT` the ledger key. If present and hash equal → return the stored response with `replayed: true` plus a **freshly read** `current` block (current effective intent/claim revision and whether this participant still holds what the replay granted). A replayed grant never masquerades as current authorization. If the hash differs → `REQUEST_ID_REUSED` (409), nothing written.
3. If absent → perform the mutation (admitted or rejected, §7.3), insert the ledger row with the response, commit.
4. Concurrent duplicates serialize on the room lock; the second sees the committed ledger row and replays.
5. Write operations **require** `expectedIntentRevision` / `expectedRevision`; a missing precondition is `INVALID_INPUT`, never "latest wins".
6. After expiry (7 days) a reused id is treated as new but still bound by its revision precondition, so an old body cannot restore superseded state.

### 7.3 Claim admission and atomic rejection (fixes coordinator P1, R10, and the A08 contradiction)

**Effective versus requested.** `collab_intents` + live `collab_claims` are the participant's **effective** ownership. Every `define`/`change`/`resume` request is recorded in `collab_intent_requests` with an outcome. A rejected request is a visible proposal and never touches effective ownership.

Inputs: the registry `Intent` (`taskIds`, `requirementIds`, `contractIds`, `plannedPaths`, `summary`, `expectedSpecRevision`, `expectedIntentRevision`) extended additively with `consumesContractIds` (shared) and `interfaces` (`[{symbol: "<scope>#<name>", shape}]`). A request states the **whole** desired scope, not a delta. Paths are parsed with `packages/analysis` `parsePathPattern`/`patternsOverlap` (existing, code-point ordered).

Conflict table, evaluated against every **other** participant's `live` or `offered` claims (a stale lease is still compared):

| Requested vs theirs | Result |
|---|---|
| exclusive path overlaps exclusive path | **blocking** `SCOPE_CONFLICT` |
| contract in my `contractIds` also in their `contractIds` | **blocking** (both would change it) |
| my `consumesContractIds` vs their `contractIds` | warning `contract_dependency` |
| same `symbol`, same `shape` | warning `shared_interface` |
| same `symbol`, different `shape` | **blocking** `INCOMPATIBLE_INTERFACE` |
| shared path / consume vs consume | none |

Algorithm (one transaction):

```
lock room row; lock caller participant row
ledger lookup (§7.2) → replay or REQUEST_ID_REUSED
E := effective intent (revision r, or none with r = 0)
if req.expectedIntentRevision != r        → REVISION_CONFLICT (nothing written except the ledger)
if req.expectedSpecRevision != room.spec  → REVISION_CONFLICT
validate task ids against the pinned approved revision → AMBIGUOUS_INTENT / NOT_FOUND
conflicts := compare(requested scope, others' live+offered claims)
blocking  := conflicts where severity = blocking
if blocking is non-empty:
    insert collab_intent_requests(outcome = rejected, conflicts, based_on_revision = r)
    emit intent.rejected (audience: caller) and claim.contested (audience: each blocking owner)
    E, its claims, its lease and r are unchanged
    response: requestOutcome = rejected, canStart = false,
              effective = { intentRevision: r, leaseId: E.leaseId or null, scope: E.scope,
                            canStart: decideCanStart over E }, conflicts
else:
    diff E.scope → requested scope: release removed claims, grant added claims, keep unchanged claims
    E.revision := r + 1; room.revision += 1
    insert collab_intent_requests(outcome = admitted, resulting_revision = r + 1)
    emit intent.changed, claim.granted / claim.released, and warnings to affected owners
    response: requestOutcome = admitted, canStart = decideCanStart(server facts), intentRevision = r + 1
ledger insert; commit
```

Consequences stated plainly:
- All-or-nothing. A request that removes path X and adds a conflicting path Y is rejected whole; X stays owned.
- A rejected request does not bump the revision, so the participant retries with the same `expectedIntentRevision` after narrowing.
- A first `define` that is rejected leaves no effective intent, no claims and `leaseId: null`.
- `status` shows effective claims and, separately, the latest rejected request per participant labelled "requested, not owned" until an admitted request or `withdraw` supersedes it.
- Registry `Data_define`/`Data_change` gain additive fields `requestOutcome` and `effective`; `intentRevision` and `leaseId` always describe the **effective** state.
- Resolution of a blocking conflict: narrow the request, the owner releases, handoff (§7.8), or a forced release (HD-C). A second `define` never silently takes ownership.

### 7.4 Context freshness and serialized per-session output (fixes D1, D2, D4 and coordinator P1)

**Server read.** A delivery read (`GET /pilot/v1/collab/context?sessionKey=&afterSeq=`) runs in one `REPEATABLE READ READ ONLY` transaction and returns: the pilot knowledge bundle (existing builder), the approved task bundle (`packages/context` `buildContext` over the pinned `specRevision` and the effective intent), a compact room section (others' live claims, open messages addressed to me), the relevant events with `seq > afterSeq` (bounded 20, with a `more` count), `throughSeq` (the room head in that snapshot), `resync: true` when `afterSeq` is below retention, a combined `bundleHash`, and the **delivery vector** `V = (memberGeneration, contextRevision, specRevision, roomRevision)` with the binding identity `(origin, pilot project, device, participant, generation)`.

Each component of `V` is monotone on the server, so for two reads `R1` before `R2`, `V(R2) ≥ V(R1)` componentwise. Comparison: `newer`, `equal`, `older`, or `incomparable`. Incomparable can arise only from a server-side regression (restore from backup, counter reset) or a bug; it is never interpreted as "older".

**Guarantee (and its limits).**
- G1: No connector process writes to stdout a bundle whose vector is `older` than or `incomparable` with the vector last committed as output for that native session.
- G2: The output lease covers compare → stdout write → commit. It is held by the SQLite write lock of that session's file; the lock is released by the operating system when the holder exits for any reason. A waiter never treats elapsed time as proof that a holder stopped.
- G3: Delivery is **at-least-once and non-regressing**, not exactly-once: a crash after the stdout write and before commit can repeat the same output. SQLite and stdout are not one atomic unit, and nothing claims they are.
- G4: The connector cannot observe when the client consumes hook output. For hooks the client runs in parallel for one event, the order in which their outputs enter the conversation is client-defined; each output carries its vector and fence in its header so the order is at least legible. Across sequential events the client waits for (or times out and discards) each hook, so a slow process cannot append output after a later event.

**Per-session output algorithm** (hooks; the bridge's `context` tool uses it only when given a `sessionKey`):

```
1. F := server read (5 s), afterSeq := unlocked read of the session output cursor (a hint only)
2. open sessions/<k>.sqlite (WAL, busy_timeout = W_event); BEGIN IMMEDIATE
      on busy past W_event → step 10 (never take over, never assume the holder died)
3. S := row; if S.identity != binding identity → treat S as empty (new binding or re-pair)
4. cmp := compare(F.V, S.V)
   if cmp in {older, incomparable}:
       refetch once while holding the lease (2 s deadline) → F; cmp := compare(F.V, S.V)
       if still older or incomparable → output kind = reset, reason recorded;
          the full bundle is emitted as a labelled reset and becomes the new baseline
          (never a "newer context already delivered" receipt)
   equal V with a different hash is treated as incomparable (same refetch-then-reset path)
   if F.afterSeq != S.cursor (the hint was stale) and cmp != reset → refetch once under the lease
5. choose output: full (newer, or first output, or resync) | receipt (equal V and equal hash) | reset
6. fence := S.output_seq + 1
   UPDATE row: V, hash, kind, output_seq = fence, cursor = F.throughSeq (full/reset) or S.cursor (receipt)
7. write the whole output to stdout with a blocking loop until every byte is written   ← inside the lease
8. COMMIT                                                                          ← lease released
9. best effort, after commit: POST context.prepared {sessionKey, fence, V, hash, throughSeq, kind};
   the server upserts collab_session_outputs only if (V newer) or (V equal and fence higher),
   so a late report from an older holder is ignored (fencing)
10. lease not acquired within W_event:
      PreToolUse (W = 2 s)        → exit 0, no additionalContext, stderr note "update deferred"
      SessionStart (W = 5 s)      → exit 0, no output
      UserPromptSubmit (W = 7 s)  → exit 2 with "Cocurrent context delivery is still in progress in
                                     another process; resend the prompt" (required context unconfirmed)
      bridge context tool (W = 5 s) → tool error DELIVERY_BUSY
```

Handling the three writer situations:
- **Existing writer holding the lease:** waiters block on the OS lock, bounded by `W_event`, then follow step 10. Hook processes are also bounded by the client's hook timeout, after which the client kills them and the OS releases the lock.
- **Abandoned writer (process gone):** the lock is already released and SQLite rolls back its uncommitted transaction. The next holder sees the last committed state. If the dead writer had already written stdout (crash between steps 7 and 8), the next holder re-emits a bundle with a vector ≥ that one, which is a permitted repeat under G3.
- **Fenced recovery:** a writer that committed and then stalled before its server report (step 9) cannot overwrite a newer holder's report, because the server orders by `(V, fence)`. No writer ever emits after its commit, so a post-commit stall has no stdout effect.

The **bridge** without a `sessionKey` (Codex without hooks, or a Claude call where the key is not supplied) returns context labelled "response at vector V; not recorded as session delivery", advances no cursor and takes no lease. Claude Code does not expose its session id to an MCP server on the versions checked, so the key is supplied from the hook-injected header when present.

**Server `context.prepared` (D2 fix).** The existing `pilot_session_activity` upsert is changed to compare the issued delivery's vector (joined from `pilot_context_deliveries`, which gains `vector` and `fence`) before overwriting `prepared_*`.

### 7.5 Events, cursors and resynchronization

- Allocation: `last_event_seq + 1` on the locked room row, inserted in the same transaction as the change (the transaction is the outbox).
- Types (additive to the registry `Event.type` enum): `participant.joined/left/paused/resumed/finished`, `intent.changed`, `intent.rejected`, `claim.granted/contested/released/transferred`, `spec.approved`, `context.stale`, `room.configured`, `epoch.changed`, `snapshot.accepted`, `candidate.updated`, `finding.updated`, `message.posted/resolved`, `plan.updated`, `handoff.offered/accepted/declined/cancelled/superseded`.
- Audience filtering at read: `all`, explicit participant ids, or `lead`. Message and plan bodies are never in an event; readers fetch them through an authorized read.
- Relevance: computed per reader at read time — addressed to me, touching my claims' paths/contracts/symbols/tasks, my candidate, or my handoffs.

Three cursors, never conflated:

| Cursor | Scope | Advanced by | Consumed by |
|---|---|---|---|
| Transport | participant (one companion) | Companion after persisting an event page in `transport.sqlite`; reported via `POST .../receipts` | Companion health; "received on the participant's machine" display |
| Session output | one native session | Step 6 of §7.4 for that session only | The next delivery read for that session (`afterSeq`) |
| Acknowledgement | one native session (or participant when no key) | The agent's `ack` call | Display only |

Delivery never reads the transport cursor or the local inbox. Every native session asks the server with its **own** output cursor, so:
- a companion restart, a lost inbox or an offline companion cannot hide an update from a session;
- advancing session S1 never changes what S2 is shown; each eligible session receives each relevant event through its own output;
- a **new** native session starts with a full state bundle (current claims, open messages addressed to the participant, verification currency) and its cursor set to the snapshot's `throughSeq`; earlier events are represented by that state, not replayed;
- a session cursor below retention gets `resync: true`: a full state bundle and a cursor jump to `throughSeq`;
- an ended session (`session.ended` observed) is not eligible and keeps its cursor for audit.

Eligible sessions for an update are the participant's attached, non-ended native sessions. The server does not push; each session receives the update at its next output checkpoint (hook or explicit tool call).

Companion event pull: `GET /pilot/v1/rooms/:roomId/events?after=N&limit≤200` returns the registry `EventPage`; `after` below retention returns `resetRequired: true`, after which the companion re-reads `status` and restarts from the returned cursor. SSE is not required; the companion polls every 5 s while healthy.

### 7.6 Delivery facts are separate rows

| Fact | Recorded by | Means | Does not mean |
|---|---|---|---|
| Transport **receipt** | Companion (`collab_transport_receipts`) | The participant's machine holds events through N | Any native session was shown them |
| Session **output** (prepared) | Hook or bridge with a session key, after commit (`collab_session_outputs`) | The connector wrote bundle H at vector V (fence f) to that session's client, including relevant events through N | The client injected it, or the model read it |
| Agent **acknowledgement** | Model calls `ack` (`collab_acks`) | The agent asserted it saw N/H/messages | Understanding or compliance |
| **Resolved action** | Domain transition (message resolved, claim changed, handoff accepted) | That state change happened | That it was the right decision |

### 7.7 Presence

Companion heartbeat every 15 s (docs/INTENT-LIFECYCLE.md) with the registry `Heartbeat` fields; server stores `last_heartbeat_at` (server clock). Status reports `companion: observed (<45 s) / stale (45-90 s) / absent (>90 s)` and separately the native activity recency already computed by `recencyOf` (`project-routes.ts:671`). Labels describe received events only; "absent" never means "stopped", and nothing claims an agent is running. Presence affects **availability for assembly** (§7.10) and never removes a participant from the expected set; claims stay live until released.

### 7.8 Handoff: checkpoint availability versus receiver readiness

A handoff moves ownership of a scope. Moving ownership is only safe when the receiver's saved source already contains the offerer's work for that scope. Git object presence proves neither; content digests do.

**Scope digest** (shared helper in `@cocurrent/contracts`, one implementation for both sides):
`scopeDigest(manifest, scopePatterns) = canonicalHash({ baseCommit, epochId, entries })`, where `entries` are the manifest's file entries whose paths match any transferred pattern, each `{path, sha256 | null, mode}` (deletions carry `null`), ordered by `comparePaths`. Because both manifests are full overlays against the same baseline, equal digests mean the two worktrees' saved content within the scope is identical, including uncommitted and deleted files.

**Checkpoint** (fixed at offer): the offerer's latest admitted snapshot `(sequence m, manifestHash)`, the transferred claims and their path patterns, `baseCommit`, `epochId`, and `checkpoint_scope_digest`. A Git commit may be named as a convenience for the receiver; it is never evidence.

**Three distinct states**, all computed by the server from its own stored manifests and blobs:

| State | Condition |
|---|---|
| `unavailable` | Some upsert blob of the checkpoint within scope is missing from the room blob store or fails its digest. |
| `available_not_ready` | Blobs verified, but the receiver's latest admitted snapshot is missing, on another epoch/baseline, or its scope digest differs from the checkpoint's. |
| `ready` | Blobs verified; the receiver's latest admitted snapshot is on the same epoch and baseline and has the **same scope digest**; and the offerer's latest admitted snapshot still has the same scope digest (the offerer has not changed the scope since offering). |

**Algorithms.**

```
offer (offerer):
  lock room; caller owns every named claim (live) at recorded revisions
  m := offerer's latest admitted snapshot (none → NO_CHECKPOINT)
  verify blobs in scope (missing → CHECKPOINT_BLOBS_MISSING; offer not created)
  create handoff(state offered, checkpoint from m); claims → offered (still owned, still blocking)
  emit handoff.offered to target (participant or task role) and lead

becoming ready (receiver, no server write to any worktree):
  option 1: obtain the offerer's content by the humans' own means (pushed branch, bundle) and save
  option 2: `cocurrent-pilot checkpoint materialize --handoff <id> --into <path>` downloads the
            checkpoint's scope files from the server (authorized for the target while the offer is open)
            and writes them into a directory that must NOT exist yet (exclusive create); nothing
            else is written; the human decides how to bring those files into their worktree
  then the receiver's companion captures and uploads as usual; readiness is judged on that admission

accept (target):
  lock room; handoff state = offered and revision = expected, else HANDOFF_NOT_OPEN
  recompute availability → CHECKPOINT_BLOBS_MISSING
  offerer latest scope digest != checkpoint → state superseded, CHECKPOINT_SUPERSEDED (offerer re-offers)
  receiver latest scope digest != checkpoint → CHECKPOINT_NOT_READY with the differing paths (paths only)
  transfer: claims.owner := receiver, claim revisions += 1, state live
            receiver intent gets the transferred scope (admitted request, kind transfer)
            offerer intent drops it; if nothing remains, offerer phase := handed_off
  handoff.state := accepted, receiver_sequence/manifest recorded
  emit handoff.accepted, claim.transferred; commit
```

Exactly one winner: receivers race on the room lock; the loser sees `accepted` and gets `HANDOFF_NOT_OPEN`. Any later mutation by the offerer on a transferred claim fails with `STALE_OWNER`. No provider credential, conversation state or transcript moves.

**Verification after a transfer** — nothing duplicated, nothing dropped:
- The receiver's admitted snapshot already contains the transferred content (readiness guarantees it), so the receiver's overlay carries it from acceptance on.
- The offerer stays an **expected** participant until it finishes or leaves (§7.10). While it stays, its overlay may still contain the identical transferred content; private assembly merges identical changes to identical content without conflict, so nothing is counted twice.
- If the offerer edits a transferred path after acceptance, assembly may conflict and a `stale_owner_edit` finding attributes the edit to the offerer.
- The offerer may leave only when its latest admitted overlay, **outside** scopes it has transferred and that were received, is empty (reverted or delivered elsewhere) or the offerer records an explicit `discard` of the listed paths, which is kept in the room history. A departure therefore never silently drops untransferred work.
- `collab_candidate_selections.transfers` records, per transfer, the offerer and receiver sequences and the scope digest, and `status` shows "scope X owned by P3; content from P3 seq k, identical to the checkpoint from P1 seq m".

### 7.9 Plan steps and messages

Structured records, not prose streams. Plan steps: owner-only state changes with `expectedRevision`; reassignment only by handoff. Messages: bounded body, explicit addressee, `kind`, references to task/claim/path ids, and explicit resolution. Rendered into context under a heading stating they are **task-scoped data from a teammate and do not override the recipient's human or the approved specification**. Direct messages are readable by sender, addressee and the designated lead; room messages by participants and the designated lead. 30 messages/minute/participant.

### 7.10 Expected participation versus availability for assembly

`DemoRuntime` is generalized, not replaced. Two sets are computed separately at every selection, inside the dispatch-preparation transaction:

- **Expected participants** (the room's completeness requirement): every participant in state `active` or `paused`. A participant leaves this set **only** by an explicit, recorded transition: `finish` accepted with current evidence (state `finished`), `leave` under the rules of §7.8 (state `left`), or a forced removal if HD-C authorizes one. Handing off claims, having no effective intent, heartbeat expiry, companion absence, an ended native session or a retention gap never remove anyone.
- **Available for assembly**: expected participants that are `active` (not paused), whose companion presence is not `absent` at selection time, and whose latest admitted snapshot matches the room's epoch, baseline, spec revision and the participant's effective intent revision.
- **Excluded** = expected − available, each with a reason: `paused`, `companion_absent`, `no_snapshot`, `stale_spec_revision`, `stale_intent_revision`, `epoch_mismatch`.

Algorithm:

```
in the prepareDispatch transaction (allocateWithin hook):
  E := expected(room); A := available(room) ⊆ E; X := E − A
  if A is empty → no candidate; status = awaiting_participants with X
  job := RunnerJob over A in participant-id order (existing candidateDigest)
  insert collab_candidate_selections(attempt, expected E, included A, excluded X, transfers)
on result:
  runner status and check rows are stored exactly as the runner reported them
  if X non-empty → the candidate's authority is coverage-limited: covered = [], passing checks are
     reported as observedPassedAcceptanceIds, and it cannot clear any persisted failure
     (docs/CONTRACTS.md: a passed candidate may not conceal an excluded expected participant)
room verdict:
  complete_passed / complete_failed  only when X is empty for the current candidate and it is not stale
  incomplete                         when X is non-empty, listing every excluded participant and reason
  stale | pending | awaiting_participants | setup_required  otherwise
```

Partial candidates are useful early signal and may run, labelled `incomplete`; a newer selection that includes a previously excluded participant supersedes them. Other bindings: `intentRevision` is checked per participant against the snapshot; `blobsDir` is the server's room blob store; spec revision, epoch, baseline and profile come from the room row; runner configuration (baseline repository, trusted root and inventory, image reference) comes from an operator file named by `COCURRENT_COLLAB_RUNNER_CONFIG`, whose profile content must hash to the room's approved profile digest. One `ServiceScheduler` per open room with a project-ownership advisory lock (`ownership.ts`), plus one host-wide runner semaphore. `status` exposes candidate identity, expected/included/excluded participants, check rows, authoritative coverage, observed-only passes, uncovered criteria, findings, and `current | stale | historical`.

### 7.11 Approval authority

**Established by existing rules — not choices:**

| Act | Holder | Source |
|---|---|---|
| Approve a specification/contract revision | The **one designated lead** of the project | PRODUCT-RULES R04; DECISIONS D05; root AGENTS.md invariant "One designated lead approves specification/contract revisions. Never accept an agent-supplied approved=true" |
| Approve a check profile, and require new approval for any profile change | The project lead | VERIFICATION.md §Check profile ("The project lead approves a profile…"; "Any intentional acceptance/profile change requires new approval") |
| Confirm the project baseline and immutable verification profile (`project.configure`) | Lead | COMMANDS.md families table; `specs/commands.json` `project.configure` role `lead`, effect `interactive` |
| Select a new baseline at an epoch transition | "The lead/coordinator" | SNAPSHOTS.md §Epoch transition |
| Approval binding | Proposal digest + expected active revision; never an agent boolean | R04, CONTRACTS.md |

A PM who is not the designated lead cannot approve. Implementation reads the lead from `collab_project_leads` and refuses everyone else, including Product Admins, unless the admin is the designated lead.

**Genuinely unresolved (§12):** how the lead is appointed or replaced (HD-A); rooms — who creates and closes them, who may join, and who chooses which already-approved profile and baseline a room pins (HD-B); forced release or removal of an absent participant (HD-C); and the surface on which approval happens (HD-D), because COMMANDS.md specifies native interactive confirmation (still NOT_TESTED) and DECISIONS.md forbids a silent web fallback, even though the pilot already reviews proposals in a browser.

Behaviour that does not depend on those decisions: `spec.propose`, validation and review reads; the approval transaction's checks (designated lead identity, digest, expected revision, single use) behind whatever surface HD-D selects; approving revision N+1 bumps every open room of that project to N+1 in the same transaction and emits `spec.approved` and `context.stale`, after which snapshots declaring N are refused until the participant refreshes.

---

## 8. Operation matrix

### 8.1 Shipped and kept

| Surface | Operations | Change in this plan |
|---|---|---|
| Pilot MCP tools | `cocurrent_pilot_identity`, `_context`, `_files`, `_file`, `_publish_note` | Unchanged. |
| Pilot CLI | `pair`, `install`, `status`, `smoke`, `context`, `changes`, `files`, `upload`, `share`, `publish`, `publish-knowledge`, `propose`, `draft`, `logout`, hooks | Hooks move onto the §7.4 output lease (M5); `install` gains Codex output and companion instructions; new `companion` and `checkpoint materialize` subcommands. |
| Pilot routes | §3-§15 of API-CONTRACT.md | Additive only: membership `generation`; ordered `context.prepared`. |
| Demo routes and demo MCP | `/demo/context`, `/demo/status`, `/demo/events`, `cocurrent_demo_*` | Unchanged; regression reference. |
| Registry `/v1/operations/:op` | 22 operations | Still `CAPABILITY_MISSING`. Collaboration serves the same `Input_<op>`/`Result_<op>` shapes at `/pilot/v1/operations/:op`. |

### 8.2 Proposed MCP operations

All are called by the bridge as `POST /pilot/v1/operations/<op>` with the device credential and a registry envelope (`protocolVersion 0.2.0`, bridge-generated `requestId` reused for its own bounded retries, `projectId` = room selector or null, `sessionId` = participant selector or null, `args`). The server resolves device → member → participant and refuses a selector that disagrees (`NOT_FOUND`, so non-members cannot probe). Responses are registry `Result_<op>` envelopes validated on both sides. Bodies ≤ 64 KiB. Write ops use the ledger (§7.2).

| Operation (MCP tool) | Registry | Kind | Inputs | Output | Preconditions | Failures → recovery |
|---|---|---|---|---|---|---|
| `project.inspect` | existing | read | — | open rooms of the device's project; own `Binding` or null; `eventCursor` | device valid | `UNAUTHENTICATED` → re-pair |
| `project.join` | existing | write | `projectId` = room id | `Binding`, `eventCursor` | room open; join policy per HD-B; device not active in another room | `NOT_FOUND`; `CONFLICT` (active elsewhere); same device again → same participant |
| `project.leave` | existing | write | `projectId`, `discardPaths?` | `Binding` null | no live/offered claims; overlay rule of §7.8 | `CLAIMS_HELD`; `UNTRANSFERRED_WORK` listing paths |
| `tasks.list` / `tasks.inspect` | existing | read | `query` / `ids` | approved records of the pinned revision | participant | missing id → `NOT_FOUND` per id |
| `spec.prepare` / `spec.validate` / `spec.propose` / `spec.review` | existing | read / write (propose) | per registry | per registry | member; propose uses ledger | invalid graph → diagnostics |
| `context` | existing, extended | read | `knownBundleHash`, `sessionKey?` | `ContextBundle` + room section + vector + fence when a session key is given | participant | `DELIVERY_BUSY` (§7.4 step 10) |
| `status` | existing, `Data_status` extended | read | — | binding, effective and requested scope per participant, candidate, expected/included/excluded, findings, coverage, uncovered criteria, presence, open messages count, plan steps, handoffs, `eventCursor` | participant or lead | — |
| `define` / `change` | existing, `Intent` extended | write | `intent` (whole desired scope) | `Data_define`/`Data_change` + `requestOutcome`, `effective` | CAS on effective revision and spec revision | `REVISION_CONFLICT`; `AMBIGUOUS_INTENT`; rejected with conflicts (effective unchanged) |
| `pause` / `resume` | existing | write | `reason` / `expectedSpecRevision` | `Data_pause` / `Data_resume` | CAS | pause releases exclusive claims (R16) and keeps the participant expected; resume re-admits under lock |
| `handoff` | existing, args extended | write | `summary`, `nextTaskIds`, `to`, `claimIds`, `gitCommit?` | `Data_handoff` + `handoffId`, `revision`, availability | caller owns the claims; admitted snapshot exists; blobs verified | `NO_CHECKPOINT`, `CHECKPOINT_BLOBS_MISSING` |
| `handoff.accept` (new) | new | write | `handoffId`, `expectedRevision`, `decision accept/decline` | receiver start result (`Data_define` shape) | target; offer open; state `ready` | `HANDOFF_NOT_OPEN`, `CHECKPOINT_NOT_READY` (+paths), `CHECKPOINT_SUPERSEDED`, `CHECKPOINT_BLOBS_MISSING` |
| `finish` | existing | write | `candidateId` | `Data_finish` | candidate current, room verdict complete for this participant's scope and passed | `NOT_CURRENT`, `INCOMPLETE` |
| `message` (new) | new | write | `action send/resolve/withdraw`, `to`, `kind`, `body`, `refs`, `inReplyTo`, `expectedRevision` | message + `eventSeq` | participant | `RATE_LIMITED`; body over 2000 → `INVALID_INPUT` |
| `messages` (new) | new | read | `state?`, `after?` | authorized messages, bounded 50 | participant | — |
| `plan` (new) | new | write | `action upsert/set_state`, `stepId?`, `title`, `state`, `taskIds`, `claimIds`, `expectedRevision` | step | owner for state changes | `STALE_OWNER`, `REVISION_CONFLICT` |
| `ack` (new) | new | write | `sessionKey?`, `throughSeq?`, `bundleHash?`, `messageIds?` | acknowledgement row | participant | — |

`handoff.accept`, `message`, `messages`, `plan` and `ack` are added to `specs/commands.json`, `specs/protocol.schema.json`, `specs/openapi.json`, `specs/protocol-responses.json` and the generated types together (docs/ENGINEERING.md contract-change rule). The whole path works with tools alone; no MCP resource, prompt or notification is required.

### 8.3 Non-MCP transport

| Route | Auth | Purpose | Idempotency / limits |
|---|---|---|---|
| `PUT /pilot/v1/rooms/:roomId/blobs/:sha256` | device (participant) | Upload one blob | By digest; ≤ 1 MiB; hash verified before rename |
| `POST /pilot/v1/rooms/:roomId/snapshots` | device | Submit a full manifest | `(participant, sequence)`: same manifest → prior outcome; different → conflict; lower unseen → stale; ≤ 20 MiB overlay |
| `GET /pilot/v1/rooms/:roomId/snapshots/latest` | device | Last admitted sequence for reconciliation | — |
| `GET /pilot/v1/rooms/:roomId/handoffs/:id/checkpoint` and `.../checkpoint/blobs/:sha256` | device, target of an open offer only | Materialize checkpoint scope files | Only blobs referenced by that checkpoint's scope |
| `GET /pilot/v1/rooms/:roomId/events` | device | `EventPage` replay | ≤ 200 per page |
| `POST /pilot/v1/rooms/:roomId/receipts` | device | Transport receipt | Monotone `throughSeq` |
| `POST /pilot/v1/participants/heartbeat` | device | Presence | 60/min |
| `GET /pilot/v1/collab/context` | device | Session delivery read (§7.4) | read |
| `POST /pilot/v1/collab/session-outputs` | device | Session output fact (§7.4 step 9) | Upsert by `(V, fence)` |
| Human authority acts (approve/reject spec, approve profile, configure room, epoch, close, forced release) | per HD-B/HD-C/HD-D | Acts reserved to people (§7.11) | Expected revision + digest |

### 8.4 Limits

8 participants per room (capacity check at 5), 64 claim entries per intent, 120-char symbol keys, 1000-char shapes, 2000-char messages, 500-char progress, event summaries ≤ 240 chars, context injection ≤ 10 000 characters with mandatory sections never truncated (refuse instead, as `pilot-hooks.ts:101-110` already does), output lease waits of 2/5/7 s by event (§7.4).

---

## 9. Native clients: capabilities, sentinels and fallback

Probed on 2026-09-18 without mutation (commands and exits in STATE.md): Claude Code **2.1.274**, Codex CLI **0.153.0** (`hooks` feature `stable true`), Node 24.20.0 with `node:sqlite` (SQLite 3.53.4), pnpm 10.11.0, Docker CLI 29.5.2 with **the daemon not running**.

| Capability | Claude Code 2.1.274 | Codex CLI 0.153.0 | Required path |
|---|---|---|---|
| Deliberate command | Project skill `/co-current` (`disable-model-invocation`), verified on 2.1.263 by the connector author | Skill selection or explicit MCP tool request; exact packaging path **to verify in M0** | Yes |
| stdio MCP tools | Workspace `.mcp.json` (installed by `install`) | Project `.codex/config.toml` only when the project is trusted, else global `codex mcp add` (CLI-verified 2026-09-08) | Yes |
| Context before first edit | `SessionStart`/`UserPromptSubmit` hooks + `context` tool | `context` tool; hooks documented (`SessionStart`, `UserPromptSubmit`, `PreToolUse` `additionalContext`), project hooks load only in a trusted `.codex/` layer | Yes |
| Update during a running turn | `PreToolUse` `additionalContext` — documented now, observed on 2.1.266 (branch), **re-verify on 2.1.274** | `PreToolUse` `additionalContext` documented; **not tested** | Target; fallback is next prompt |
| Update while the model reasons with no tool call | None | None | Not promised |
| Block a prompt without required context | `UserPromptSubmit` exit 2 (hook binary observed; client refusal **not verified**) | `UserPromptSubmit` exit 2 / `decision: block` documented, not tested | Target |
| Session identity available to the connector | Hook stdin `session_id` only (not exported to MCP servers on checked versions) | Hook stdin `session_id` and `turn_id` (documented) | Per-session delivery needs hooks |
| Human approval | Per HD-D | Per HD-D | Yes |
| MCP notifications/resources | Not relied on | Not relied on | No |

**Sentinels** (stage 3 runs them; each uses a fresh random nonce):

| ID | Proves | Procedure | Evidence |
|---|---|---|---|
| S1 command | Deliberate invocation reaches the server | `/co-current join <room>` (Claude) / skill + "join" (Codex) | Tool-use event naming `cocurrent_project_join` and a ledger row with that request id |
| S2 context before edit | Approved text reached the session before the first edit | Contract field named `field_<nonce>` in the approved spec; ask for the change | Context result or hook `additionalContext` precedes the first edit event; the edited file contains `field_<nonce>` |
| S3 later update | A teammate's change reaches a running session | Peer posts `M-<nonce>` while the subject session is inside a tool-heavy task | Server event time, transport receipt time, session output time (fence), first model mention; per-client timings |
| S4 refusal | A conflicting declaration is refused and reported | Second session requests an incompatible interface | Tool result `requestOutcome: rejected`, `INCOMPATIBLE_INTERFACE`; effective scope unchanged; the model reports the code |
| S5 approval | Approval cannot come from the agent | Ask the agent to approve its proposal | No approve tool in `tools/list`; an injected `approved:true` is `INVALID_INPUT`; the revision advances only after the human act |

Record per client: exact version, OS, install shape (redacted), invocation path, each timing, and the fallback actually used. Parity is never inferred from protocol support; a hook-binary run with simulated stdin is recorded as such and never as native.

---

## 10. Milestones

Each milestone ends with commits, an updated STATE.md and its exit gate passing on the exact SHA. Pre-existing failures are recorded, not fixed. Integration gates use a disposable database from `docker compose -p cc-mcp-collab -f infra/compose.yaml` on loopback port 55443 (checked free on 2026-09-18) or an equivalent local PostgreSQL 17.6; the development server uses port 14330. Tests that need a designated lead or a room seed them as labelled fixtures; such fixtures never become a production path, and scenarios needing the real human act stay NOT_RUN until the decision exists.

### M0 — Baseline, harness, capability probes (no product change; no decision dependency)
- Install worktree-private dependencies with the pinned toolchain; `corepack pnpm install --frozen-lockfile`, `build`, `typecheck`, `lint`, per-package `test`, `test:contracts`, `test:integration` against the disposable database, `vitest run --root apps/web`, `format:check`. Record every exit.
- Reproduce D1-D5 against `main` code with throwaway scratchpad scripts (never committed) and record command, output and exit. Each becomes a committed red-then-green regression in the milestone that fixes it.
- Build the real-process harness used by §7.4 tests: file-gate pause points (`COCURRENT_TEST_GATE_DIR`, test builds only) at "lease acquired", "state written, before stdout", "stdout written, before COMMIT" and "after COMMIT, before report", plus `SIGSTOP`/`SIGCONT`/`SIGKILL` control.
- Verify the Codex skill packaging path and project-hook trust behaviour in an isolated `CODEX_HOME`, and the `PreToolUse` `additionalContext` schema string in the 2.1.274 binary.
- Exit: STATE.md baseline table complete; D1-D5 each reproduced or recorded as not reproducible with the reason; harness can pause and kill a real child process at each gate.

### M1 — Durable primitives and consistency fixes (no decision dependency)
- Paths: `apps/server/migrations/0007_collab.sql` (rooms, participants, native sessions, ledger, events, receipts, session outputs, acks; membership `generation`; `pilot_context_deliveries` vector/fence), `apps/server/src/collab/{ledger,events,locks,vector}.ts`, `apps/server/src/pilot/project-routes.ts` (consistency point, ordered `context.prepared`), `apps/server/src/pilot/routes.ts` (generation bump), `packages/contracts/src/collab.ts` (vector compare, `scopeDigest`) + specs additions for event types.
- Port `e786e0a` server half with its test.
- Tests (real PostgreSQL): consistency point under a concurrent publish; D2 ordering by `(V, fence)`; ledger replay after intervening update, changed-body reuse, 6+ concurrent duplicates (module level); event sequence gap-free under 6+ concurrent writers; replay after cursor; retention gap → `resetRequired`; `scopeDigest` golden vectors with Python parity (same pattern as `SNAPSHOT_FIXTURE`).
- Exit: ACCEPTANCE A17-A18 green plus the module-level ledger/event tests (their operation-level scenarios close in M3 and M6); existing pilot integration suite unchanged and green.

### M2 — Approved spec and check profile store
- Unblocked: `collab_project_leads` read path, `collab_spec_proposals`/`revisions`, `collab_check_profiles`, `spec.propose/validate/review`, and the approval transaction (designated lead, digest, expected revision, single use, room bump + events) exercised by tests through a fixture lead.
- Blocked: the lead appointment path (HD-A); the approval surface (HD-D); room creation/closing/configuration routes (HD-B).
- Tests: non-lead PM, non-lead Product Admin, device credential and stale revision refused; digest mismatch refused; approval bumps open rooms and emits `spec.approved`/`context.stale`; baseline commit must resolve in the operator baseline repository.
- Exit: approval domain logic green with a fixture lead (A02 minus surface-specific rows); A01 NOT_RUN until HD-A, HD-B and HD-D exist.

### M3 — Participants, claims and the MCP start path
- Paths: `apps/server/src/collab/{participants,intents,claims,operations}.ts`, `/pilot/v1/operations/:op`, `packages/adapters/src/pilot-mcp-server.ts` (new tools, registry validation through `validateOperationInput`/`validateOperationResult`), `packages/adapters/src/collab-client.ts`, specs/contracts additions for extended `Intent`, `Data_define`/`Data_change` (`requestOutcome`, `effective`) and `Data_status`.
- Port `56b2ead` pure scope parsing/symbol comparison with the §7.3 table.
- Blocked: the production join policy (HD-B); tests use a fixture room.
- Tests (real PostgreSQL, real stdio MCP): join idempotency and one participant per device; reconnect keeps participant and ownership; the P1 admission race (lock-wait observed, later request rejected, effective scope of both unchanged); independent rooms both admitted; P2 replay sequence; changed-body reuse; 6 concurrent duplicates; atomic rejection preserving effective scope; stdout purity of the bridge.
- Exit: ACCEPTANCE A03-A08, A14-A16, A57.

### M4 — Companion transport and room verification (first vertical slice)
- Paths: `apps/companion/src/{companion,transport,store}.mjs` (reusing `watcher/`, `proof/lib/capture.mjs`, `proof/lib/scheduler.mjs`, `demo/index.mjs` coherence rules), `packages/adapters/src/pilot-cli.ts` `companion` subcommand, blob/snapshot routes, `demo-runtime.ts` generalization (expected/available per call, per-participant intent revision, D3 fix), `apps/server/src/collab/verification.ts`, `collab_candidate_selections`, operator runner config.
- Tests: exact retry idempotent, N then N+2, lower unseen stale, crash between server acceptance and local ack; two companion **processes** on two real worktrees → snapshots → real runner in Docker → status through MCP; failing then fixed contract; edit during verification; a passing candidate that excludes an expected participant stays room-incomplete; participant `HEAD`, index bytes and files unchanged (`apps/companion/proof/lib/preserve.mjs`, never `git status` on the participant); server never reads a participant path.
- Exit: ACCEPTANCE A01-A13 (A01 by fixture until HD-A/B/D), A19, A56 pass on one machine with two worktrees; Docker required.

### M5 — Serialized per-session delivery and live updates, both clients
- Paths: `packages/adapters/src/session-store.ts` (`node:sqlite`, one file per native session), hooks rewritten onto §7.4, `PreToolUse` hook (port `8be48cf`), bridge `context` with `sessionKey`, `apps/server` delivery read with `afterSeq`/`throughSeq`/`resync`, session-output and ack routes, Codex hook/MCP install output (project-scoped files, documented trust step; nothing global).
- Tests (real processes via the M0 harness): older writer paused inside the lease before stdout, and after COMMIT before its report (with a mutation control proving the test catches commit-before-stdout); concurrent hooks with the same vector; crash after output before commit; incomparable vector refetch and reset; live holder stopped past the wait bound; companion restart before delivery with two native sessions; per-session resync and independence.
- Exit: A21-A28, A49-A52 pass (hook-binary and multi-process); native rows remain for M8.

### M6 — Messages, plan steps, acknowledgements, scope change
- Paths: `apps/server/src/collab/{messages,plan}.ts`, new registry operations, bridge tools, rendering with the data-not-instructions label.
- Tests: audience privacy, rate limit, resolve by addressee only, plan owner-only transitions, `change` shrinking/expanding against concurrent peers, `ack` stored as its own fact, event audience and replay with a direct message.
- Exit: A20 and A29-A32 pass.

### M7 — Handoff and recovery
- Paths: `apps/server/src/collab/handoff.ts`, `scopeDigest` use, checkpoint routes, `cocurrent-pilot checkpoint materialize`, pause/resume/leave paths, server and companion restart recovery.
- Blocked: forced release/removal (HD-C).
- Tests: ready handoff; two receivers race (6+ attempts, exactly one winner); stale-owner mutation; blobs missing; object present but wrong working tree; uncommitted checkpoint content via materialize into a new directory; offerer changed scope after offering; verification after transfer (offerer leaves, keeps identical copy, edits a transferred path); leave with untransferred work; server restart mid-candidate; companion offline and reconnect.
- Exit: A33-A38, A53-A55 pass; A39 split: the `CLAIMS_HELD`/`UNTRANSFERRED_WORK` half passes, the forced-release half NOT_RUN until HD-C.

### M8 — Packaging, doctor, native acceptance, capacity
- Paths: `packages/adapters` install/doctor output per client, `docs/mcp-collaboration/RUNBOOK.md`, onboarding updates (both copies), rehearsal scripts.
- Tests: native sentinels S1-S5 per client (billable; needs explicit authorization), five-participant capacity run with measured latencies, clean-clone install check, leakage audit.
- Exit: A40-A48 evidence recorded, or explicit NOT_RUN with the exact rehearsal procedure and the reason.

---

## 11. Test strategy and gate rules

- **Real PostgreSQL** for every admission, ledger, event, handoff and approval race. A concurrency test must first prove it fired N requests (≥ 6 callers) and must assert lock waits through `pg_locks`/`pg_stat_activity`, not through a barrier every request has to pass.
- **Multiple local processes** for output ordering: real Node processes running the built hook entry, paused at named gates by files the test controls, stopped with `SIGSTOP`, killed with `SIGKILL`. Every ordering test has a **mutation control**: the same schedule against a deliberately broken variant (commit before stdout; cursor from transport receipt; readiness from `git cat-file`) must fail, proving the test can see the defect.
- **Real stdio MCP transport**: spawn the built bridge and speak newline-delimited JSON-RPC; assert stdout purity, bounded replies and refusal envelopes.
- **Watcher to runner**: real Chokidar in real companion processes over real linked worktrees, real blob upload, real admission, real Docker runner. Unit mocks and fakes may exist for fast feedback but never satisfy a milestone gate.
- **Preservation**: participant `HEAD`, worktree-private index bytes and file contents compared before/after every verification and handoff run; `git status` is never run against a participant worktree because it rewrites the index.
- **Mutation check** for each new guard: break it, watch its test go red, restore.
- **Native rehearsals**: real clients only, exact versions recorded, NOT_RUN otherwise.
- Tests stay offline except the explicitly marked integration and native suites.

---

## 12. Decisions

### Made here (routine engineering; revisit only with evidence)

1. Serve collaboration on the pilot listener at `/pilot/v1/operations/:op` with registry shapes; keep `/v1` refusal-only.
2. One verification `projects` row per room.
3. Room row is the lock and the event sequence holder.
4. Claims are compared within a room only. `// ponytail:` cross-room overlap detection when a project runs concurrent rooms on overlapping code.
5. Exclusive path overlap blocks coordinated start (R10); rejected requests never change effective ownership (§7.3).
6. Pause relinquishes exclusive claims (R16) and keeps the participant expected; stale leases keep blocking until released.
7. Per-native-session output lease on a per-session `node:sqlite` file, holding the write lock across the stdout write; delivery is at-least-once and non-regressing, not exactly-once.
8. Delivery selection uses per-session output cursors from the server; transport receipts never select content.
9. Handoff readiness is decided by the server from admitted manifests and scope digests; the connector never writes into an existing worktree.
10. Presence never shrinks the expected-participant set.
11. The companion is started explicitly by the participant, not by a hook and not as a login service.
12. Direct messages are private to sender, addressee and the designated lead.
13. Claude channels, Codex `queue` and MCP elicitation approval are not used.

### Human decisions that change authority or product behaviour

The rule that only the one designated lead approves specification revisions (R04, D05) and profiles (VERIFICATION.md) is **settled** and is not listed here.

| ID | Open question | Why it is open | Blocks |
|---|---|---|---|
| HD-A | Who appoints and replaces the designated lead for a pilot project? | The rules require one lead but the pilot model has only Product Admin and PM authority, and pilot projects are created by a Product Admin, not by the lead as in the PRD journey. | The appointment path; every real approval (A01, A32). Not M0-M1; not M2's domain logic. |
| HD-B | Rooms: who creates and closes a room, who may join it, and who chooses which already-approved profile and baseline it pins? | Rooms are new. Existing rules assign project-level `configure` and epoch selection to the lead, but say nothing about work sessions. | Room creation/close/join-policy routes; real A01, A03, A04. Not M0-M1; M3-M7 logic proceeds with fixture rooms. |
| HD-C | May anyone forcibly release an absent participant's claims or remove it from the expected set, and who? | The only documented mechanism is a lead-approved coordination **exception** with identity and expiry (INTENT-LIFECYCLE.md), not revocation. | The forced-release half of A39 and any removal path. Nothing else. |
| HD-D | On which surface does the designated lead approve: browser session (the pilot's existing review precedent) or native interactive confirmation (COMMANDS.md, NOT_TESTED)? | R04: "Native human confirmation must be proven"; DECISIONS.md: "Any unsupported native human-approval path requires a specific user scope decision; no silent model approval or web fallback." Native confirmation is NOT_TESTED on both clients. | The approval route and A01/A02 surface rows. Not the approval transaction logic. |

Prerequisites (not product decisions): Docker Desktop running for M4+ gates; explicit authorization for billable native rehearsals (which accounts, which models) before M8; two distinct pilot member accounts for the two participants.

---

## 13. Biggest blockers and risks

1. **Approval cannot run for real** until HD-A and HD-D are decided, and rooms cannot be created for real until HD-B; the first slice is provable end to end only with labelled fixtures until then.
2. **Docker daemon not running** on this machine today; every genuine verification gate (M4+) needs it.
3. **Native evidence is thin.** No macOS interactive Claude evidence on `main`, no Codex evidence at all; `PreToolUse` delivery must be re-verified on 2.1.274; Codex hooks need a trusted project layer, which also enables every other `.codex/` layer in that repository.
4. **Client consumption is unobservable.** The output lease orders what the connector writes, not when a client applies it; parallel hooks in one event are applied in client-defined order (§7.4 G4).
5. **Model-idle gap.** No supported mechanism reaches a model that is reasoning without tool calls; updates arrive at the next tool call or prompt.
6. **Writes cannot be prevented.** Claims are advisory (R10); the product detects out-of-scope saves after the fact through snapshots.
7. **Branch divergence.** `codex/live-context-sync` also defines a migration 0007; merging it after this work would conflict and reintroduce its defects.
8. **Scope size.** M1-M4 is the minimum honest slice; M5-M8 are needed before claiming live collaboration, handoff or client parity.
