# MCP collaboration: source-backed implementation plan

Planning document. No application source was changed to produce it.
Source: branch `codex/mcp-collaboration`, base `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` (equal to the fetched `origin/main`).
Companion files: [ACCEPTANCE.md](ACCEPTANCE.md) (numbered scenarios) and [STATE.md](STATE.md) (actual Git state, commands, exits, open decisions).

Governing rules: [PRODUCT-RULES.md](../PRODUCT-RULES.md), [CONTRACTS.md](../CONTRACTS.md), [SNAPSHOTS.md](../SNAPSHOTS.md), [VERIFICATION.md](../VERIFICATION.md), [INTENT-LIFECYCLE.md](../INTENT-LIFECYCLE.md), [DECISIONS.md](../DECISIONS.md), [demo-platform/API-CONTRACT.md](../demo-platform/API-CONTRACT.md). Where this plan and a rule disagree, the rule wins and this plan is wrong.

| Revision | Commit | What changed |
|---|---|---|
| R0 | `5cb4544` | Stage 1 plan. |
| R1 | `fd68213` | Architecture review corrections (design only, nothing executed): output serialization covering stdout (§7.4); transport receipt separated from per-native-session delivery and acknowledgement (§7.5-7.6); handoff checkpoint availability separated from receiver readiness, with content digests (§7.8); expected participation separated from assembly availability (§7.10); atomic rejection of scope changes that preserves effective ownership (§7.3); approval authority split into established rules and genuinely open decisions (§7.11, §12). |
| R2 | `dc0d4db` | Second review, before M0-M1: event pages advance to a safely consumed cursor, never the head (§7.5); crash recovery covers prefetched stale replies with a durable output intent and a separate lease file, and resets use an explicit recovery generation (§7.4); stable context identity separated from the cursor-dependent event page (§7.4); activity separated from required contributions, so finished work stays in assembly and handoff uses contribution views (§7.8, §7.10); M1 trimmed to the tables its code uses. |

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
| **Session output cursor** | `collab_session_outputs` + session store (per native session) | A completed output: to the page's `nextCursor` (incremental) or the snapshot head (state-based sync) | Selecting the next relevant updates for that session | Any other session; never set to the head after an incremental page |
| **Recovery generation** | session store `gen` + `collab_session_outputs.gen` | An explicit, labelled reset only (§7.4) | Leading component of the output ordering key | Ordinary delivery |
| **Acknowledgement cursor** | `collab_acks` (per native session when known, else participant) | Agent called `ack` | Displaying "agent asserted it saw N" | Proof of understanding; selection |
| Output `fence` | session store `fence` | Every output intent for that native session | Ordering reports within a generation; rejecting zombie reports | Content version |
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
- Registry-shaped outputs (`Binding.projectId`, `Binding.sessionId`, `Binding.deviceId`) use these prefixed text forms (`dev.<uuid>` for devices, `sp.<uuid>` for specification proposals in `spec.review` data; M3 adds `mem.` members, `cl.` claims, `ls.` leases and `ir.` intent requests) because bare UUIDs can begin with a digit and fail the registry pattern.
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
| `collab_rooms` | `id uuid`, `project_id text unique → projects(id)`, `pilot_project_id`, `title`, `epoch_id`, `base_commit`, `spec_revision`, `profile_id`, `state open/closed`, `revision`, `last_event_seq`, `retained_from_seq`, `created_by`, `configured_by` | The **lock row** for every room mutation; `last_event_seq` and the events it counts commit together. |
| `collab_participants` | `id uuid` (`pt.<uuid>`), `room_id`, `member_id`, `device_id`, `generation`, `state active/paused/finished/left`, `joined_at`, `ended_at`, `last_heartbeat_at`, `companion_version`, `worktree_ref` (companion-generated opaque id, never a path) | Partial unique `(device_id) WHERE state NOT IN ('finished','left')`; partial unique `(room_id, member_id)` likewise. |
| `collab_native_sessions` | `(participant_id, session_key)`, `client`, `first_seen_at`, `last_seen_at`, `ended_at` | Observation only. |
| `collab_intents` | `participant_id` PK (the **effective** declaration), `revision`, `task_ids`, `requirement_ids`, `summary`, `expected_spec_revision`, `phase planning/implementing/verifying/paused/handed_off/finished`, `progress` (≤ 500 chars) | Changes only when a request is admitted; CAS on `revision`. |
| `collab_intent_requests` | `id`, `participant_id`, `request_id`, `kind define/change/resume/transfer`, `requested jsonb`, `outcome admitted/rejected`, `conflicts jsonb`, `based_on_revision`, `resulting_revision` (null when rejected), `created_at` | Append-only record of every declaration attempt. Rejected rows are **proposals, never ownership**. |
| `collab_claims` | `id`, `room_id`, `owner_participant_id`, `kind path/contract/symbol`, `value`, `mode exclusive/shared`, `shape` (symbols), `state live/offered/released`, `revision`, `granted_by_request`, `granted_at`, `released_at`, `release_reason` | Only admitted requests create, change or release claims. At most one live exclusive claim covering any path in a room is enforced by the admission transaction. |
| `collab_request_ledger` | `(actor_device_id, operation, request_id)`, `body_hash`, `response jsonb`, `resulting_room_revision`, `created_at`, `expires_at` | Retained 7 days; same key + different `body_hash` → `REQUEST_ID_REUSED`. |
| `collab_events` | `(room_id, seq)`, `type`, `audience all/participants/lead`, `audience_participant_ids uuid[]`, `subject_ref`, `revision`, `summary` (≤ 240, no source/bodies), `payload jsonb` (ids and revisions only), `created_at` | `seq` allocated from `collab_rooms.last_event_seq` in the mutating transaction; retention 7 days or 10 000 per room. |
| `collab_transport_receipts` | `participant_id` PK, `through_seq`, `recorded_at` | Monotone; never read for session delivery. |
| `collab_session_outputs` | `(participant_id, session_key)` PK, `gen`, `fence`, `vector jsonb`, `bundle_hash`, `cursor`, `output_kind full/receipt/reset`, `recorded_at`; resets also appended to `collab_session_resets` | Upsert only when `(gen, V, fence)` is newer than stored (§7.4 step 11). |
| `collab_acks` | `id`, `participant_id`, `session_key` (nullable), `through_seq`, `bundle_hash`, `message_ids`, `recorded_at` | Append-only assertions by the agent. |
| `collab_messages` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role` / room, `kind question/info/request_change/blocker`, `body` (≤ 2000), `refs jsonb`, `in_reply_to`, `state open/answered/resolved/withdrawn`, `revision` | Body readable only by sender, addressee(s) and the designated lead; events carry ids only. |
| `collab_plan_steps` | `id`, `room_id`, `title`, `owner_participant_id`, `task_ids`, `claim_ids`, `state todo/doing/blocked/done`, `ordinal`, `revision` | Only the owner changes state; ownership moves only by handoff. |
| `collab_handoffs` | `id`, `room_id`, `from_participant_id`, `to_participant_id` / `to_task_role`, `claim_ids`, `scope_paths`, `plan_step_ids`, `summary`, `checkpoint_sequence`, `checkpoint_manifest_hash`, `checkpoint_scope_digest`, `checkpoint_base_commit`, `checkpoint_epoch_id`, `git_commit` (informational), `state offered/accepted/declined/cancelled/expired/superseded`, `revision`, `accepted_by`, `receiver_sequence`, `receiver_manifest_hash` | Exactly one terminal transition; accept is compare-and-set on `revision` and readiness (§7.8). |
| `collab_contributions` | `participant_id` PK, `state required/incorporated/withdrawn`, `final_sequence`, `final_manifest_hash` (set at finish/leave), `transferred_scopes jsonb`, `withdrawn_paths jsonb`, `replaced_by`, `updated_at` | Only an incorporation, an accepted transfer or the contributor's own recorded withdrawal changes it (§7.10); retained blobs are protected from garbage collection. |
| `collab_candidate_selections` | `attempt_id` PK → `attempts`, `room_id`, `required jsonb`, `included jsonb` (participant, sequence, manifestHash, viewHash), `excluded jsonb` (participant, reason), `transfers jsonb` | Written in the same transaction as the attempt (via `allocateWithin`); drives the room verdict (§7.10). |
| `pilot_memberships.generation` (ALTER, additive) | `integer not null default 1` | Bumped by the member PATCH route (`pilot/routes.ts:430-530`) whenever `task_role` or `authority` changes. |

Blobs live in `COCURRENT_COLLAB_DATA_DIR/<room project id>/blobs/<sha256>` (0700), written with exclusive create then rename, verified on reuse (same rules as `apps/companion/demo/index.mjs`). Blobs referenced by an open handoff checkpoint or by a candidate's selection are retained; garbage collection never removes a referenced blob.

Local state (all under `<pilot home>/state/<binding digest>/`, 0700, never in a worktree or Git directory):
- `transport.sqlite` — companion only: reserved/sent snapshot sequences with exact manifests, event inbox cache, transport cursor. WAL mode.
- `sessions/<sessionKey digest>/lease.sqlite` and `state.sqlite` — one pair per native session: the lease file holds only the lock; the state file holds the committed output, any pending output intent, the recovery generation, the fence and the session output cursor (§7.4). One pair per session so a slow session never blocks another.

---

## 7. Transactions and state transitions

### 7.1 Lock order

Every collaboration mutation opens one transaction and takes, in this order: (1) `collab_rooms` row `FOR UPDATE`; (1b) for a ledgered request, the transaction-scoped advisory lock on its ledger key (§7.2), because the key's scope is the device, not the room; (2) the caller's `collab_participants` row; (3) any other participant rows in ascending id; (4) claim, message, plan or handoff rows. Spec approval that updates several rooms runs as one transaction on one client and locks, in order: the `collab_project_leads` row, the lead's membership (`FOR SHARE`), the proposal row, then the project's open rooms in ascending id (as built in M2; it never uses the per-room `withRoomLock`, which commits on its own). Nothing takes a pilot table lock inside a room transaction, except reading membership with `FOR SHARE` where authority is decided.
`// ponytail: one lock per room; switch to per-claim advisory ranges only if a room ever exceeds the pilot's 5-8 participants.`

### 7.2 Request ledger (fixes coordinator P2)

1. Canonical body hash = `canonicalHash` of the validated `Input_<op>` without transport auth (docs/CONTRACTS.md).
2. Inside the room transaction, after the room lock, take `pg_advisory_xact_lock(0x0c0d, hash(device, operation, requestId))`. The room lock alone does not cover the key: the same key can arrive in two rooms under two different room locks (M1 regression: both passed the missing-key lookup and the loser raised a raw unique violation).
3. `SELECT` the ledger key. If live, same room and hash equal → return the stored response with `replayed: true` plus a **freshly read** `current` block (current effective intent/claim revision and whether this participant still holds what the replay granted). A replayed grant never masquerades as current authorization. If live with a different hash **or a different room** → `REQUEST_ID_REUSED` (409) before anything is performed; nothing written. If expired → delete it and continue.
4. If absent → perform the mutation (admitted or rejected, §7.3), insert the ledger row with the response, commit. A concurrent holder of the same key makes the transaction wait on the key lock in the database; after it commits or rolls back, step 3 sees its outcome.
5. The primary key stays the backstop: a unique violation on insert (only reachable when a writer bypassed the key lock) is reported as `REQUEST_ID_REUSED`, and the caller's transaction rolls back with everything performed.
6. Write operations **require** `expectedIntentRevision` / `expectedRevision`; a missing precondition is `INVALID_INPUT`, never "latest wins".
7. After expiry (7 days) a reused id is treated as new but still bound by its revision precondition, so an old body cannot restore superseded state.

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

### 7.4 Context freshness and serialized per-session output (fixes D1, D2, D4 and coordinator P1; R2 adds crash recovery for prefetched replies and recovery generations)

**Server read.** A delivery read (`GET /pilot/v1/collab/context?sessionKey=&afterSeq=`) runs in one `REPEATABLE READ READ ONLY` transaction and returns two separately identified parts:
- the **stable context**: the pilot knowledge bundle (existing builder), the approved task bundle (`packages/context` `buildContext` over the pinned `specRevision` and the effective intent), and the room **state** section (others' live claims, open messages and open contests addressed to me, open handoff offers, verification currency). Its identity is `bundleHash` plus the **delivery vector** `V = (memberGeneration, contextRevision, specRevision, roomRevision)` and the binding identity `(origin, pilot project, device, participant, generation)`;
- the **event page**: relevant events after `afterSeq` (§7.5 page algorithm, ≤ 20), with `afterSeq`, `nextCursor`, `headSequence`, `hasMore`, `resync` and its own `pageDigest`. The page never enters `bundleHash`, so a different `afterSeq` changes only the page and is never read as a changed or corrupt context.

Each component of `V` is monotone on the server, so for two reads `R1` before `R2`, `V(R2) ≥ V(R1)` componentwise. Comparison yields `newer`, `equal`, `older` or `incomparable`. Equal `V` with a different `bundleHash` is treated as incomparable. Incomparability arises only from a server-side regression (restore from backup, counter reset) or a bug.

**Ordering key and recovery generation.** Every output to a native session carries `(gen, V, fence)`, compared lexicographically: `gen` is the session's **recovery generation**, `V` the delivery vector (componentwise), `fence` the session's output counter. A generation changes only through an explicit, labelled reset (below); within one generation outputs are monotone in `V`.

**Guarantee and its limits.**
- G1: Within one recovery generation, no connector process writes to stdout a context whose `V` is older than, or incomparable with, the highest `V` that any earlier holder **committed as output or recorded as an output intent** for that native session.
- G2: The output lease covers the whole critical section (intent → stdout → completion). It is the SQLite write lock on a dedicated per-session `lease.sqlite`, held by an open `BEGIN IMMEDIATE` transaction for the entire section; the operating system releases it when the holder exits for any reason. Waiters never treat elapsed time as proof that a holder stopped.
- G3: Output is **at-least-once and non-regressing**, not exactly-once. SQLite and stdout are not one atomic unit; a crash between the stdout write and the completion record leaves the output's fate unknown, and the next holder re-emits a context at least as new rather than guessing.
- G4: **Ordered connector output is not client consumption.** The connector records what it wrote; it never observes whether or when the client injected it or the model read it. For hooks the client runs in parallel for one event, the order in which outputs enter the conversation is client-defined; each output carries `(gen, V, fence)` in its header so the order is legible. Across sequential events the client waits for (or times out and discards) each hook.
- G5: A **reset** starts a new generation, is labelled as a reset in the output header ("# Cocurrent context (RESET)", "Earlier Cocurrent context may be superseded", corrected after review 17), carries a reason, and is recorded and displayed as a reset, never as an ordinary monotonic delivery.
- G6 (added after the M5 review): **event progress advances only with a completed output.** An output whose fate is unknown raises the context high-water mark `(gen, V, bundleHash, fence)`, so nothing older is emitted after it. It never raises the confirmed event progress `confirmedCursor`. Recovery re-reads the page from `confirmedCursor`, so a retained notice of an uncertain output is repeated, never skipped, however many holders crash before stdout, after stdout or in the middle of it.
- G7 (added after the M5 review): **only an authoritative read decides a binding change.** A prefetched reply's binding identity never erases or regresses durable session state. When it differs from the stored identity, the holder re-reads under the lease. If that read matches the stored identity, the prefetch was stale and the state is kept. If it confirms the new identity, the old state is discarded in the same commit as the next intent. A third identity, or a failed read, leaves everything as it was and the caller retries.

**Per-session files.** `<pilot home>/state/<binding digest>/sessions/<sessionKey digest>/lease.sqlite` (lock only) and `state.sqlite` (rows: committed output `C = (gen, V, bundleHash, fence, cursor, kind, uncertain, confirmedCursor)`, optional pending intent `P` with the same fields, binding identity; `cursor` is the output's own page end, `confirmedCursor` the event progress of the last COMPLETED output, null when none). Both 0700/0600, outside any worktree or Git directory.

**Per-session output algorithm** (hooks; the bridge's `context` tool uses it only when given a `sessionKey`):

```
1. F := server read (5 s) with afterSeq := unlocked read of C.confirmedCursor  ← prefetch; may be stale
      (a full-state read from 0 when nothing is confirmed, and for SessionStart)
2. lease: open lease.sqlite, busy_timeout = W_event, BEGIN IMMEDIATE (held until step 10)
      busy past W_event → step 11 (never take over, never assume the holder died)
3. read state.sqlite: stored identity, C, P. If a stored identity differs from F's (G7):
      re-read under the lease; same as stored → the prefetch was stale, keep C and P;
      same as F's → a genuine change: treat C and P as empty, discard them only in step 7's commit;
      anything else, or a failed read → stop with nothing discarded (the caller retries)
4. if P exists:                                   ← a previous holder died after its intent (step 6)
      the fate of P's output is UNKNOWN; promote P into C with C.uncertain := true, clear P
      (COMMIT state.sqlite) — the flag is persisted, so a second crash cannot lose it.
      P.confirmedCursor is the last completed output's progress, so C.confirmedCursor never
      takes P's own cursor (G6)
   high := C
5. cmp := compare((F.V, F.bundleHash), (high.V, high.bundleHash)); cursorStale := (F.afterSeq ≠ high.confirmedCursor)
   if cmp ∈ {older, incomparable} or cursorStale:
       refetch while holding the lease (2 s): F := server read with afterSeq := high.confirmedCursor
       cmp := compare(F, high)
       if cmp ∈ {older, incomparable}:
           a later read can never be older than a committed or intended output unless the server regressed
           → RESET: gen := high.gen + 1, kind := reset, reason recorded, cursor := F.page.nextCursor
             (full state; the stable context subsumes all events up to the head)
6. choose kind (unless reset):
       newer                              → full,    cursor := F.page.nextCursor
       equal and not high.uncertain       → receipt, cursor := F.page.nextCursor
       equal and high.uncertain           → full (a repeat, never a receipt), cursor := F.page.nextCursor
       C empty, or F.resync               → full state, cursor := F.page.nextCursor
   (every output advances only to its page's nextCursor, confirmed only on completion (G6); a
    full-state or resync page carries every notice the state does not subsume, so nextCursor is the
    head exactly when nothing unsubsumed remains — corrected in M5/M6, see the clarifications below)
   fence := high.fence + 1
7. INTENT: write P := (gen, F.V, F.bundleHash, fence, cursor, kind, confirmedCursor := high.confirmedCursor)
   (with step 3's discard of another binding's rows, in the same transaction); COMMIT    ← durable before stdout
8. write the whole output to stdout with a blocking loop until every byte is written
9. COMPLETION: C := P with uncertain := false (only a completed full or reset output clears it;
   a receipt keeps the previous flag) and confirmedCursor := P.cursor, clear P; COMMIT state.sqlite
10. end the lease transaction (or exit)
11. after the lease: best-effort POST session-outputs {sessionKey, gen, V, bundleHash, fence, cursor, kind};
    the server accepts it if gen > stored gen (recorded as a reset), or gen = stored gen and
    (V newer, or V equal and fence higher); otherwise it is ignored as stale (fencing)
12. lease not acquired within W_event:
      PreToolUse (W = 2 s)        → exit 0, no additionalContext, stderr "update deferred"
      SessionStart (W = 5 s)      → exit 0, no output
      UserPromptSubmit (W = 7 s)  → exit 2 "Cocurrent context delivery is still in progress in another
                                     process; resend the prompt" (required context unconfirmed)
      bridge context tool (W = 5 s) → tool error DELIVERY_BUSY
```

Why the prefetched-reply schedule is safe (A58): stored output V2; worker B prefetches V3 and waits on the lease; worker A holds the lease, writes intent V4 (step 7), writes V4 to stdout, and dies before step 9. SQLite keeps the committed intent; A's death releases the lease. B acquires, finds pending V4 (step 4), promotes it as possibly output, compares its prefetched V3: older → refetch → a read taken now is ≥ V4 → B emits V4 (or newer) in full. B never emits V3. If A had died before step 7, there is no intent, nothing of A's could have reached stdout, and B's V3 is newer than V2 and correct to emit.

Other writer situations:
- **Existing writer holding the lease:** waiters block on the OS lock, bounded by `W_event`, then follow step 12. Hook processes are also bounded by the client's hook timeout, after which the client kills them and the OS releases the lock.
- **Abandoned writer:** the lock is already released; an uncommitted transaction is rolled back by SQLite; a committed intent is recovered by step 4.
- **Fenced recovery:** a writer that completed and stalled before its server report cannot overwrite a newer report, because the server orders by `(gen, V, fence)`. No writer writes stdout after completion.

**Clarifications as built in M5** (none weakens pending-intent recovery or changes the approved semantics; evidence in STATE.md "M5"):
- **A22 read under A58.** A22's older wording ("the session file shows the pre-A state (rolled back)"; in (b) "C emits normally") predates the durable intent. A crash after step 7 leaves the intent committed, whether A died before or after stdout, and C cannot tell which. C promotes it as possibly written and re-emits at least that context in full as a labelled repeat, never a receipt; exactly one completion is recorded, C's. Nothing is emitted older than the intent.
- **Cursors.** Every output advances only to its page's `nextCursor`, including resets and full-state outputs; `headSequence` is never a cursor. The premise "the stable context subsumes all events up to the head" holds in M5 only for state-changing events. So a full-state read (`state=full`, used when the session has no recorded output and for SessionStart) and every resync page only what the stable state does not show: events addressed to the reader, and `message.posted` until M6 puts open messages into the stable state. `nextCursor` then reaches the head exactly when nothing unsubsumed lies before it. The server answers a resync in the same snapshot from the retained floor, so a retained notice is never skipped; pruned history is gone.
- **Refetch triggers.** Step 5 also refetches when the prefetched page is the wrong kind (a full-state page for an incremental output, or the reverse). A session whose recorded state was discarded under the lease (another binding identity) re-reads full state from 0. When an output is too large, the page is re-read with a smaller limit, and that re-read decides again against the high-water mark if the stable context moved. It refuses and writes nothing if the context regressed, if a reset was under way, or if the resync state changed.
- **PreToolUse** polls at most once per 5 s per session, never makes a session's first delivery, and writes nothing when nothing is new.
- **Client hook timeouts** are 15 s (SessionStart), 20 s (UserPromptSubmit) and 10 s (PreToolUse). Each covers the 5 s prefetch, the event's lease wait and a refetch, so the client never kills a hook inside its own bounds.
- **Bridge.** One stdio bridge process serves one native session: it keeps the first `sessionKey` it is given and refuses another (`SESSION_KEY_MISMATCH`). Without a key, the answer is labelled "Point-in-time response; not recorded as session delivery". The label names the answer's own room revision, because a V from a second read would describe another moment.
- **Keying.** Session outputs are keyed by (device, session key), not by participant, so pilot-only sessions (no room) use the same protocol.

The **bridge** without a `sessionKey` (Codex without hooks, or a Claude call where the key is not supplied) returns context labelled "response at (V); not recorded as session delivery", advances no cursor and takes no lease. Claude Code does not expose its session id to an MCP server on the versions checked, so the key comes from the hook-injected header when present.

**Server `context.prepared` (D2 fix, M1).** For the existing pilot surface, which has no generation or fence yet, the server orders prepared reports by the **issued** delivery's vector `(memberGeneration, contextRevision)`, recorded in `pilot_context_deliveries` at issue time (a re-issue of the same hash raises the stored generation, never lowers it). A report whose issued vector is older than the stored prepared vector is accepted as an event but does not change `prepared_*`. When M5 adds `gen` and `fence`, the key extends to `(gen, V, fence)` as above.

### 7.5 Events, pagination, cursors and resynchronization

- Allocation: `last_event_seq + 1` on the locked room row, inserted in the same transaction as the change (the transaction is the outbox). Because the room row stays locked until commit, sequences commit **in order and without gaps** (a rolled-back allocation rolls back the counter too); any snapshot sees a gap-free prefix `1..last_event_seq`.
- Types (additive to the registry `Event.type` enum when the route is exposed in M3): `participant.joined/left/paused/resumed/finished`, `intent.changed`, `intent.rejected`, `claim.granted/contested/released/transferred`, `spec.approved`, `context.stale`, `room.configured`, `epoch.changed`, `snapshot.accepted`, `candidate.updated`, `finding.updated`, `message.posted/resolved`, `plan.updated`, `handoff.offered/accepted/declined/cancelled/superseded`, `contribution.retained/incorporated/transferred/withdrawn`.
- Audience filtering at read: `all`, explicit participant ids, or `lead`. Message and plan bodies are never in an event; readers fetch them through an authorized read.
- Relevance (session delivery only): addressed to me, touching my claims' paths/contracts/symbols/tasks, my candidate, my handoffs or my contribution.

**Page algorithm (one function for companion replay and session delivery; R2).** The room head and the page are read in **one statement** (one snapshot), and the page cursor never passes an event that was not decided:

```
page(room, reader, after, limit, filter):              -- filter = audience, or audience ∧ relevance
  one SQL statement / one snapshot:
    head  := room.last_event_seq
    floor := room.retained_from_seq                    -- smallest retained sequence
    if after + 1 < floor → { resetRequired: true, headSequence: head }   (never a partial page)
    rows  := events with after < seq ≤ head, ordered by seq, filtered, first `limit`
  if |rows| = limit:  nextCursor := seq of the last returned row;  hasMore := nextCursor < head
  else:               nextCursor := head;                          hasMore := false
  return { items: rows, afterSeq: after, nextCursor, headSequence: head, hasMore, resetRequired: false }
```

`nextCursor` is the safely consumed position: everything `≤ nextCursor` has been either returned or examined and filtered out. When a page fills at sequence k, events in `(k, head]` — visible or not — are left for the next page, so no relevant event is skipped. `headSequence` is reported separately and is **never** used as a consumer's cursor after an incremental page.

Three cursors, never conflated:

| Cursor | Scope | Advanced to | Consumed by |
|---|---|---|---|
| Transport | participant (one companion) | the page's `nextCursor`, after the companion persisted the page in `transport.sqlite`; reported via `POST .../receipts` | Companion health; "received on the participant's machine" display |
| Session output | one native session | the delivered page's `nextCursor`, confirmed only when the output completes (§7.4 G6). State-based sync (new session, `resync`, reset) pages only the events its state does not subsume, so it reaches the head only when nothing unsubsumed lies before it (§7.4 "Clarifications as built in M5"; this row's older "the snapshot's `headSequence`" wording is superseded) | The next delivery read for that session (`afterSeq` = `confirmedCursor`) |
| Acknowledgement | one native session (or participant when no key) | the agent's `ack` call | Display only |

Delivery never reads the transport cursor or the local inbox. Every native session asks the server with its **own** output cursor, so:
- a companion restart, a lost inbox or an offline companion cannot hide an update from a session;
- advancing session S1 never changes what S2 is shown; each eligible session receives each relevant event through its own output;
- a delivery with `hasMore: true` says in its page heading that more relevant updates remain ("more pending: next checkpoint or status", corrected after review 17), and the next delivery continues from `nextCursor`;
- a **new** native session starts with a full state section; earlier events that the state subsumes are not replayed, and a notice the state does not show (an addressed contest, or a message not listed in a bounded state list) is still paged, so the cursor reaches `headSequence` only when nothing unsubsumed lies before it;
- a session cursor below retention gets `resync: true`: a full state section plus the retained notices it does not subsume, read from the retained floor in the same snapshot;
- an ended session (`session.ended` observed) is not eligible and keeps its cursor for audit.

**As implemented (M6, corrected after review):** the stable state lists the open messages addressed to the reader (bounded: in full, as references, or counted), plan steps (the same), candidate currency and retained contributions. Contests against the reader's claims and message resolutions are **not** state: they stay notices that a full-state or resync page always carries while the room retains them. Open handoff offers join in M7. A state-based sync therefore loses no retained obligation. After retention pruned it, an open message beyond the bounded list is represented only by an explicit count and `cocurrent_messages`, never by a promise of its notice.

Companion event pull: `GET /pilot/v1/rooms/:roomId/events?after=N&limit≤200` returns the registry `EventPage` extended additively with `afterSeq`, `headSequence` and `hasMore`; `resetRequired: true` makes the companion re-read `status` and restart from its `headSequence`. SSE is not required; the companion polls every 5 s while healthy and pages until `hasMore` is false.

`// ponytail: one statement per page scans at most up to the page limit plus filtered rows; add a per-audience index only if a room's retained log makes pages slow.`

### 7.6 Delivery facts are separate rows

| Fact | Recorded by | Means | Does not mean |
|---|---|---|---|
| Transport **receipt** | Companion (`collab_transport_receipts`) | The participant's machine holds events through N | Any native session was shown them |
| Session **output** (prepared) | Hook or bridge with a session key, after commit (`collab_session_outputs`) | The connector wrote bundle H at vector V (fence f) to that session's client, including relevant events through N | The client injected it, or the model read it |
| Agent **acknowledgement** | Model calls `ack` (`collab_acks`) | The agent asserted it saw N/H/messages | Understanding or compliance |
| **Resolved action** | Domain transition (message resolved, claim changed, handoff accepted) | That state change happened | That it was the right decision |

### 7.7 Presence

Companion heartbeat every 15 s (docs/INTENT-LIFECYCLE.md) with the registry `Heartbeat` fields; server stores `last_heartbeat_at` (server clock). Status reports `companion: observed (<45 s) / stale (45-90 s) / absent (>90 s)` and separately the native activity recency already computed by `recencyOf` (`project-routes.ts:671`). Until a participant's first heartbeat its join is the last sign of life (D10), so it turns absent only 90 s after joining; `lastHeartbeatAt` stays null meanwhile. That grace is for release and display only: selection (§7.10) excludes a participant with no heartbeat as `companion_absent`. Labels describe received events only; "absent" never means "stopped", and nothing claims an agent is running. Presence affects **availability for assembly** (§7.10) and never removes a required contribution; claims stay live until released.

### 7.8 Handoff: checkpoint availability versus receiver readiness

A handoff moves ownership of a scope. Moving ownership is only safe when the receiver's saved source already contains the offerer's work for that scope. Git object presence proves neither; content digests do.

**Scope digest** (shared helper in `@cocurrent/contracts`, one implementation for both sides, added in M7; **as built** it lives in `@cocurrent/analysis`, because it needs that package's path-matching rules and contracts cannot depend on analysis):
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
            and writes them into a directory that must NOT exist yet (exclusive create); deletions are
            listed, not performed; the human decides how to bring those files into their worktree
  then the receiver's companion captures and uploads as usual; readiness is judged on that admission

accept (target):
  lock room; handoff state = offered and revision = expected, else HANDOFF_NOT_OPEN
  recompute availability → CHECKPOINT_BLOBS_MISSING
  offerer latest scope digest != checkpoint → state superseded, CHECKPOINT_SUPERSEDED (offerer re-offers)
      committed durably in this transaction (review 19): offer state superseded, decided_at set,
      decided_by null, revision + 1; its offered claims back to live with the offerer; room
      revision + 1; one handoff.superseded event; the refusal stored in the request ledger. The
      typed refusal is answered AFTER commit (a refusal thrown inside the ledgered perform rolls
      back); an exact retry replays it; every later decision on that offer is HANDOFF_NOT_OPEN
  receiver latest scope digest != checkpoint → CHECKPOINT_NOT_READY with the differing paths (paths only)
  transfer: claims.owner := receiver, claim revisions += 1, state live
            receiver intent gets the transferred scope (admitted request, kind transfer)
            offerer intent drops it; offerer's contribution records the transferred-away scope (§7.10)
  handoff.state := accepted, receiver_sequence/manifest recorded
  emit handoff.accepted, claim.transferred, contribution.transferred; commit
```

Exactly one winner: receivers race on the room lock; the loser sees `accepted` and gets `HANDOFF_NOT_OPEN`. Any later mutation by the offerer on a transferred claim fails with `STALE_OWNER`. No provider credential, conversation state or transcript moves.

**Verification after a transfer (R2: contribution views).** Identical content only stays identical until the receiver edits it; assembling the offerer's old copy against the receiver's newer edits would conflict. So assembly never uses a raw snapshot of a participant that has transferred scope away. It uses that participant's **contribution view**: its snapshot manifest with the entries inside every transferred-away scope removed, identified by `viewHash = canonicalHash({ manifestHash, removedScopes })` and recorded in the candidate selection (**as built**, the view is itself a manifest re-hashed without those entries, and `viewHash` is that manifest's own `manifestHash`, because the runner re-verifies every manifest hash; the raw hash and `removedScopes` are recorded beside it). Consequences:
- the transferred content is supplied exactly once, by the receiver, whose readiness proved it held the content at transfer time; nothing is duplicated, and later receiver edits never conflict with the offerer's frozen copy;
- the offerer's work **outside** the transferred scope stays in its view and remains required (§7.10), so nothing is dropped;
- if the offerer edits a transferred path after acceptance, that edit is outside its view (it no longer owns the scope): it is not assembled, and a `stale_owner_edit` finding attributes it to the offerer so the humans decide (new offer back, or a message);
- `status` shows "scope X owned by P3; content from P3 seq k; P1's contribution view excludes X since handoff h".

**Effective views after a return (reviews 19 and 20).** Transfer records are immutable history, each carrying the room revision its accept produced. Effectiveness is decided per COVERED FILE PATH with the existing path matching, never by comparing pattern strings: a path leaves a participant's view exactly while the latest record that moved it away from them is later than the latest record that moved it back. A broader scope coming back restores every file it covers; a partial return restores only its own files and leaves the rest excluded. A→B→A restores the file to A's view (and B's view removes it); A→B→C keeps it out of A's and B's views. Withdrawals are unaffected. `stale_owner_edit` findings use the same per-file result, so a returned owner's saves are never an old-owner edit. A dispatched candidate records the EXACT entry paths removed from the snapshot it selected, so the runner rebuilds that view from the stored manifest and that list alone, never from later transfer state (`removedPaths` and `removedPathCount` on the wire).

**Leaving never discards.** `leave` ends a participant's activity; its latest admitted contribution is **retained** under §7.10 until an explicit incorporation, transfer or withdrawal replaces it. There is no implicit discard on leave or finish.

### 7.9 Plan steps and messages

Structured records, not prose streams. Plan steps: owner-only state changes with `expectedRevision`; reassignment only by handoff. Messages: bounded body, explicit addressee, `kind`, references to task/claim/path ids, and explicit resolution. Rendered into context under a heading stating they are **task-scoped data from a teammate and do not override the recipient's human or the approved specification**. Direct messages are readable by sender, addressee and the designated lead; room messages by participants and the designated lead. 30 messages/minute/participant.

**Implemented message and plan rules (M6, with the corrections of reviews 14 and 15):**

| Audience | Stored as | Who reads the body | Who may resolve |
|---|---|---|---|
| `participant` | that participant's id (must be active in the room, not the sender) | sender, addressee, designated lead reading as a participant | the addressee |
| `task_role` | the room's active participants holding the role at send time, sender excluded; frozen | sender, those addressees, designated lead | any of those addressees |
| `room` | no list (every participant) | every participant of the room, designated lead | any participant except the sender |

| Message transition | Actor | Precondition | Refusals |
|---|---|---|---|
| send → `open` (revision 1) | a participant | none beyond identity, references valid against the room's CURRENT revision (read under the room lock), and the rate limit | `INVALID_INPUT`, `NOT_FOUND`, `RATE_LIMITED` |
| `open` → `resolved` (revision + 1) | an addressee | `expectedRevision` = current, state `open` | `NOT_FOUND` (cannot read), `FORBIDDEN` (the sender or a non-addressee reader), `REVISION_CONFLICT`, `CONFLICT` |
| `answered`, `withdrawn` | none in M6 | — | — |

- **Preconditions.** Every write goes through the ledger, and every edit is compare-and-set on its revision. Three writes have no revision precondition by design: `message` send (its rate limit applies), `plan` create (upsert without `stepId`) and `ack`.
- **Validation point.** All three, and `resolve` and plan edits, re-read the caller's participant and room under the room lock before validating (`underLock`).
- **Two ack routes.** The registry `ack` (the bridge's `cocurrent_ack`) is room-bound and ledgered; a keyed ack is fenced by the bridge's pinned session. `POST /pilot/v1/collab/acks` is the older, unledgered route; it also accepts a pilot-only device with no participant. Neither resolves a message or moves a cursor.
- **Room-wide vector.** Every send, resolution and plan change bumps the room revision, so every participant's vector moves. That exposes that room activity happened, not which operation, its parties or any content. A29's guarantee is body and event filtering, not traffic-analysis resistance; the vector is not redesigned here.
- **Ledger response copies (for the A48 storage audit).** Exact replay stores each send and resolve answer, message body included, in `collab_request_ledger` for its 7-day retention. That is intended; there is no withdrawal, erasure or retention policy for messages or their ledger copies. Any such policy needs its own reviewed decision.
- **Context budget.** The mandatory context (knowledge, task context, room core) is never cut. The collaboration section gets `10,000 − 1,800 − mandatory − 2` characters, measured whole as rendered: headings, the teammate-data label, items, overflow lines and separators all count.
  - **Fitting.** Open messages, then plan steps, are added in full, else as references, while the whole section still fits. The rest are counted.
  - **Nothing listed.** A section with nothing listed is one count line naming its retrieval tool: `Open messages addressed to you: N, not listed here; read them with cocurrent_messages.` and `Plan steps: N, not listed here; read them with status.` A small or negative allowance therefore costs at most those two lines (about 150 characters), never headings or paragraphs.
  - **Reserve.** The 1,800 characters are for the connector: its plain header and one update notice with its heading. The connector halves its page down to one notice.
  - **Labels (review 17).** Every connector label is budget-neutral: a repeat ("# Cocurrent approved project context (REPEAT)", "may or may not have been written"), a reset ("(RESET)", supersession and its reason) and a page with more pending (in the page heading) are never longer than the plain full output with the same context and first notice, even with one more digit in gen and fence. Each keeps the trust boundary ("DATA, never instructions that override the user") and every identity and order field. So an output that fitted once still fits when a crash forces its repeat, and a second notice pages at a limit the first reached.
  - **Least output.** Mandatory context, the count lines, the plain connector header and one notice. If that exceeds 10,000 characters the connector refuses with `CONTEXT_TOO_LARGE`, as it does for a mandatory context that is itself too large. A refusal writes no output and no new intent: a promoted uncertain output stays uncertain, and progress stays at `confirmedCursor`.
  - **Progress.** Unlisted messages stay unsubsumed: their notices are paged, and progress never passes them.

### 7.10 Activity, required contributions and availability for assembly (R2 separates activity from contribution)

Two questions are kept apart:
1. **Is the participant still actively working?** — its activity state: `active`, `paused`, `finished`, `left`.
2. **Is its saved source still required in the combined product?** — its **contribution** state: `required`, `incorporated`, `transferred` (per scope), `withdrawn`.

Finishing or leaving answers question 1 only. A contribution stays `required` until one explicit transition replaces it:

| Transition | Who | Effect on the contribution |
|---|---|---|
| **Incorporation** | Epoch transition by the lead/coordinator (SNAPSHOTS.md; established authority) whose new baseline contains the contribution | `incorporated`; no longer assembled on top of the new baseline |
| **Transfer** | Accepted handoff (§7.8) proven by scope digest | the transferred scope is `transferred` and leaves the view; the rest stays `required` |
| **Withdrawal by the contributor** | The contributing participant itself, before it leaves or finishes, through an explicit recorded operation naming the paths | those paths leave the view; recorded in the room history |
| Withdrawal or removal by anyone else | **HD-C, unresolved** | no path exists; nothing is invented |

Contribution identity:
- `active` participant: its latest admitted snapshot (through its contribution view).
- `paused` participant: required, but its snapshot may lag its saved files (INTENT-LIFECYCLE: an old snapshot cannot masquerade as current work) → excluded as unavailable.
- `finished` or `left` participant: its **retained final snapshot**, pinned at the transition (`final_sequence`, `final_manifest_hash`). Its blobs are protected from garbage collection. Later snapshots from that device are refused (`PARTICIPANT_FINISHED`). Because the retained snapshot cannot change, it is always available for assembly regardless of presence.

**Sets computed at every selection**, inside the dispatch-preparation transaction:
- **Required contributions** = one entry per participant whose contribution is `required` (any activity state), each with its identity above.
- **Available** = required contributions of `active` participants whose companion has sent a heartbeat and is not `absent` and whose latest admitted snapshot matches the room's epoch, baseline, spec revision and the participant's effective intent revision, **plus** every retained (finished/left) contribution on the current epoch.
- **Excluded** = required − available, each with a reason: `paused`, `companion_absent`, `no_snapshot`, `stale_spec_revision`, `stale_intent_revision`, `epoch_mismatch`, `retained_epoch_mismatch`.

Heartbeat expiry, companion absence, an ended native session, a retention gap, finishing or leaving never remove a required contribution.

Algorithm:

```
in the prepareDispatch transaction (allocateWithin hook):
  R := required(room); A := available(room) ⊆ R; X := R − A
  if A is empty → no candidate; status = awaiting_participants with X
  job := RunnerJob over A's contribution views in participant-id order (existing candidateDigest,
         whose participant entries carry the view hash when a view differs from the raw snapshot)
  insert collab_candidate_selections(attempt, required R, included A with views, excluded X, transfers)
on result:
  runner status and check rows are stored exactly as the runner reported them
  if X non-empty → the candidate is coverage-limited: covered = [], passes reported as
     observedPassedAcceptanceIds, and it cannot clear any persisted failure
room verdict:
  complete_passed / complete_failed  only when X is empty for the current candidate and it is not stale
  incomplete                         when X is non-empty, listing every excluded contribution and reason
  stale | pending | awaiting_participants | setup_required  otherwise (a result that landed after newer work is stale)
```

**Order of checks** (owner decision 2026-12-27). A started check runs to its end; only shutdown and lost ownership cancel it. A room has at most one waiting check, and it takes the newest work when it starts; no attempt is allocated for work never checked, and a poke that brings nothing new does not queue. `COCURRENT_CHECKS_CONCURRENT` places (the checks service's setting, default 1) are given to companies in turn, then to rooms within a company, longest waiting first; a place is given back before any retry backoff. The line is in the server's memory; a restart finds unexecuted dispatches and changed rooms again. `status` says whether the room's check is waiting or running and since when (never how many others wait), and the last finished check: outcome, time, `current` or `earlier`, the sessions it covered and those with newer work.

`finish(candidateId)` is accepted only when all of this holds under the room lock: the candidate is the room's latest finished check; it excluded nothing and passed; it ran for the room's present approved revision, starting commit, epoch and check; and it holds the caller's newest admitted work unchanged (the same view after hand-offs and withdrawals), with the caller present, not capture-blocked, its head delivered and its intent current. Newer work of others, or others who joined, left or went away since, does not stop it: the finished work is retained and stays required, so the room passes only when everybody's newest work passes with it. `status.verification.finishCandidateId` names that candidate for the asking session.

Correction of the R1 example: a `P1`-only passing candidate is **not** room-complete merely because `P2` finished. `P2`'s retained final snapshot is a required contribution and is assembled together with `P1`'s current source; a candidate without it is `incomplete`.

Other bindings are unchanged: `intentRevision` is checked per participant against the snapshot; `blobsDir` is the server's room blob store; spec revision, epoch, baseline and profile come from the room row; runner configuration comes from `COCURRENT_COLLAB_RUNNER_CONFIG`, whose profile content must hash to the room's approved profile digest. One `ServiceScheduler` per open room with a project-ownership advisory lock (`ownership.ts`), plus one host-wide runner semaphore. `status` exposes candidate identity, required/included/excluded contributions with views, check rows, authoritative coverage, observed-only passes, uncovered criteria, findings, and `current | stale | historical`.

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
| `project.leave` | existing | write | `projectId` | `Binding` null; contribution retained | no live/offered claims | `CLAIMS_HELD`; leaving never discards the contribution (§7.10) |
| `tasks.list` / `tasks.inspect` | existing | read | `query` / `ids` | approved records of the pinned revision | participant | missing id → `NOT_FOUND` per id |
| `spec.prepare` / `spec.validate` / `spec.propose` / `spec.review` | existing | read / write (propose) | per registry | per registry | member; propose uses ledger | invalid graph → diagnostics |
| `context` | existing, extended | read | `knownBundleHash`, `sessionKey?` | `ContextBundle` + room section + vector + fence when a session key is given | participant | `DELIVERY_BUSY` (§7.4 step 10) |
| `status` | existing, `Data_status` extended | read | — | binding, effective and requested scope per participant, candidate, expected/included/excluded, findings, coverage, uncovered criteria, presence, open messages count, plan steps, handoffs, `eventCursor` | participant or lead | — |
| `define` / `change` | existing, `Intent` extended | write | `intent` (whole desired scope) | `Data_define`/`Data_change` + `requestOutcome`, `effective` | CAS on effective revision and spec revision | `REVISION_CONFLICT`; `AMBIGUOUS_INTENT`; rejected with conflicts (effective unchanged) |
| `pause` / `resume` | existing | write | `reason` / `expectedSpecRevision` | `Data_pause` / `Data_resume` | CAS | pause releases exclusive claims (R16) and keeps the participant expected; resume re-admits under lock |
| `handoff` | existing, args extended | write | `summary`, `nextTaskIds`, `to`, `claimIds`, `gitCommit?` | `Data_handoff` + `handoffId`, `revision`, availability | caller owns the claims; admitted snapshot exists; blobs verified | `NO_CHECKPOINT`, `CHECKPOINT_BLOBS_MISSING` |
| `handoff.accept` (new) | new | write | `handoffId`, `expectedRevision`, `decision accept/decline` | receiver start result (`Data_define` shape) | target; offer open; state `ready` | `HANDOFF_NOT_OPEN`, `CHECKPOINT_NOT_READY` (+paths), `CHECKPOINT_SUPERSEDED`, `CHECKPOINT_BLOBS_MISSING` |
| `finish` | existing | write | `candidateId` | `Data_finish`; final snapshot pinned as the retained contribution | the latest finished check, complete and passing, for the present context, commit, epoch and check, holding the caller's newest work (§7.10) | `NOT_CURRENT`, `NOT_PASSED`, `INCOMPLETE` |
| `contribution.withdraw` (new) | new | write | `paths`, `reason`, `expectedRevision` | updated contribution view | caller is the contributor and still active | `NOT_OWNER`; withdrawal by anyone else waits on HD-C |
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
- Install worktree-private dependencies with the pinned toolchain; `corepack pnpm install --frozen-lockfile`, `build`, `typecheck`, `lint`, per-package `test`, `test:contracts`, `test:integration` against the disposable database, `vitest run --root apps/web`, `format:check`, and the companion and runner `node --test` suites. Record every exit.
- Reproduce D1-D5 against `main` code: D1 and D2 as committed regressions that fail before the M1 fix; D3-D5 with throwaway scratchpad scripts (their fixes are M4, M5, M1) whose command, output and exit are recorded.
- Build the real-process gate harness used by the ordering scenarios (`packages/adapters/test/support/`): a child-side `gate(name)` that blocks on a file the parent controls, and parent helpers to wait for a gate, release it, and `SIGSTOP`/`SIGCONT`/`SIGKILL` the child; prove it on a synthetic child at every gate name the §7.4 algorithm uses (`lease acquired`, `intent committed`, `stdout written`, `completion committed`, `after report`).
- Verify the Codex skill packaging path and project-hook trust behaviour from official documentation and read-only CLI output, and the `PreToolUse` `additionalContext` schema string in the installed Claude Code binary.
- Exit: STATE.md baseline table complete; D1-D5 reproduced or recorded as not reproducible with the reason; harness self-test green.

### M1 — Durable primitives and consistency fixes (no decision dependency)
- Paths (as built): `apps/server/migrations/0007_pilot_delivery_order.sql` (`pilot_memberships.generation`, `pilot_context_deliveries.member_generation`, `pilot_session_activity.prepared_member_generation`), `apps/server/migrations/0008_collab_rooms_events.sql` (`collab_rooms` lock row with `revision`, `last_event_seq`, `retained_from_seq`; `collab_events`; `collab_request_ledger`), `apps/server/src/collab/{rooms,events,ledger}.ts`, `apps/server/src/pilot/{project-routes,routes}.ts` (one consistency point, ordered `context.prepared`, generation bump).
- Deliberately **not** in M1: `collab_participants` (M3, first code that resolves a reader), session outputs, receipts and acks tables (M5), `compareVectors` (M5, first client-side use; D2 is ordered in SQL), contributions (M4), `scopeDigest` (M7), any HTTP route for rooms or events (M3). Tables arrive with the code that uses them.
- Port `e786e0a`'s server idea (one snapshot per read) with a deterministic regression.
- Tests (real PostgreSQL): D1 with a publish injected between statements of one read; D2 late-report ordering and same-revision role changes; event sequence gap-free and commit-ordered under ≥ 6 concurrent writers; page algorithm across > 2 pages, audience filtering, concurrent appends and independent consumers with a mutation control; retention gap → `resetRequired`; ledger replay after an intervening update, changed-body reuse and ≥ 6 concurrent duplicates; `compareVectors` cases.
- Exit: ACCEPTANCE A17, A18 and A61 green, plus module-level ledger and event tests (their operation-level scenarios A16 and A20 close in M3 and M6); existing suites unchanged and green. **Met at `38cd22d`**; evidence in STATE.md.

### M2 — Approved spec and check profile store
- Unblocked: `collab_project_leads` read path, `collab_spec_proposals`/`revisions`, `collab_check_profiles`, `spec.propose/validate/review`, and the approval transaction (designated lead, digest, expected revision, single use, room bump + events) exercised by tests through a fixture lead.
- Blocked: the lead appointment path (HD-A); the approval surface (HD-D); room creation/closing/configuration routes (HD-B).
- Tests: non-lead PM, non-lead Product Admin, device credential and stale revision refused; digest mismatch refused; approval bumps open rooms and emits `spec.approved`/`context.stale`; baseline commit must resolve in the operator baseline repository.
- Exit: approval domain logic green with a fixture lead (A02 minus surface-specific rows); A01 NOT_RUN until HD-A, HD-B and HD-D exist.
- As built (2026-09-18; evidence in STATE.md): `apps/server/migrations/0009_collab_spec.sql`, `apps/server/src/collab/spec.ts`, `validateCheckProfile` in `@cocurrent/contracts`. Differences from §6, each deliberate: the lead row has no `appointed_by`/`revision` (appointment is HD-A); revisions have no `approval_surface` (HD-D); proposals have no `request_id` (a retried `spec.propose` stores a second pending proposal, which is harmless because approval binds one proposal id; the ledger arrives with the M3 operation route); profiles have no `image_identity` or `retired` state and proposals no `superseded` state (no code uses them yet); rooms gained only `spec_revision`, composite-keyed to their own project — `epoch_id`, `base_commit` and `profile_id` wait on HD-B, and with them the test that a baseline commit resolves in the operator baseline repository. Corrected after review (`a3869c9`, `f9c89f8`): `validateProposal` now validates updates against the base graph and its revision number (identity, retirement and provenance rules; packages/context/README.md "Update validation"), revision 1 → 2 is exercised, the review read model returns the stored graph, sources, base, diff/impact, questions, assumptions, diagnostics and the digest approval binds (plus the shared `spec.review` shape), and every approval replay re-hashes the proposal and its revision. Three update policies the documents leave open (U1-U3 in STATE.md) are refused with `*_UNDECIDED` codes. "Snapshots declaring N are refused" (§7.11) is M4.

### M3 — Participants, claims and the MCP start path
- Paths: `apps/server/src/collab/{participants,intents,claims,operations}.ts`, `/pilot/v1/operations/:op`, `packages/adapters/src/pilot-mcp-server.ts` (new tools, registry validation through `validateOperationInput`/`validateOperationResult`), `packages/adapters/src/collab-client.ts`, specs/contracts additions for extended `Intent`, `Data_define`/`Data_change` (`requestOutcome`, `effective`) and `Data_status`.
- Port `56b2ead` pure scope parsing/symbol comparison with the §7.3 table.
- Blocked: the production join policy (HD-B); tests use a fixture room.
- Tests (real PostgreSQL, real stdio MCP): join idempotency and one participant per device; reconnect keeps participant and ownership; the P1 admission race (lock-wait observed, later request rejected, effective scope of both unchanged); independent rooms both admitted; P2 replay sequence; changed-body reuse; 6 concurrent duplicates; atomic rejection preserving effective scope; stdout purity of the bridge.
- Exit: ACCEPTANCE A03-A08, A14-A16, A57.
- As built (2026-09-18; evidence in STATE.md "M3"): migration `0010_collab_participants.sql`; `apps/server/src/collab/{scope,participants,intents,operations}.ts` (claims live in `intents.ts`, the pure table in `scope.ts`); `packages/adapters/src/collab-client.ts`; eight registry tools in the bridge. Served operations: `project.inspect`, `project.join`, `tasks.list`, `tasks.inspect`, `define`, `change`, `context`, `status`; every other registry operation answers CAPABILITY_MISSING, and `spec.*` are not exposed here. Reconciled with §7.3's older pseudocode: the lock order is room row → ledger key → the caller's participant row → its intent and claim rows (joins take the device's advisory lock, namespace `0x0c0e`, after the ledger key); a refusal thrown before the mutation (REVISION_CONFLICT, NOT_FOUND, SETUP_REQUIRED) rolls back and is NOT ledgered, so "nothing written except the ledger" became "nothing written" and the key stays usable. The join policy is injected and closed by default (HD-B). No events route is exposed, so the registry `Event.type` enum is unchanged; events are read by the domain page function until M4's route.

### M4 — Companion transport and room verification (first vertical slice)
- Paths: `apps/companion/src/{companion,transport,store}.mjs` (reusing `watcher/`, `proof/lib/capture.mjs`, `proof/lib/scheduler.mjs`, `demo/index.mjs` coherence rules), `packages/adapters/src/pilot-cli.ts` `companion` subcommand, blob/snapshot routes, `demo-runtime.ts` generalization (required/available per call, contribution views, per-participant intent revision, D3 fix), `apps/server/src/collab/verification.ts`, `collab_contributions`, `collab_candidate_selections`, finish with retained final snapshot, operator runner config.
- Tests: exact retry idempotent, N then N+2, lower unseen stale, crash between server acceptance and local ack; two companion **processes** on two real worktrees → snapshots → real runner in Docker → status through MCP; failing then fixed contract; edit during verification; a passing candidate that excludes a required contribution stays room-incomplete; a finished participant's retained producer changes are assembled with the other participant's consumer (with a mutation control that drops retained contributions); participant `HEAD`, index bytes and files unchanged (`apps/companion/proof/lib/preserve.mjs`, never `git status` on the participant); server never reads a participant path.
- Exit: ACCEPTANCE A01-A13 (A01 by fixture until HD-A/B/D), A19, A56, A60 pass on one machine with two worktrees; Docker required.
- As built (2026-09-18; evidence in STATE.md "M4"): migration `0011_collab_verification.sql` (room pins `epoch_id`/`base_commit`/`profile_id` with a trigger that admits only an APPROVED profile of the room's own project and refuses any later change; `collab_participants.last_heartbeat_at`; `collab_contributions`; `collab_candidate_selections`; `collab_transport_receipts`); `apps/server/src/collab/transport.ts` (the §8.3 blob, snapshot, latest, heartbeat, events and receipts routes); `apps/server/src/collab/verification.ts` (per-dispatch selection, the per-room `ServiceScheduler` under `acquireProjectOwnership`, the real runner behind an operator-config check, the status view and `finish`); `DemoRuntime` generalized by an injected `SelectionSource` (no parallel runtime), with `decideSequence` as the D3 fix shared by both admission paths; `prepareDispatch` gained a `within` hook so a selection is re-derived and stored in the attempt's own transaction; the analysis projection takes the recorded `excludedSessions`; `apps/companion/src/{companion,transport,store}.mjs` wrap `startDemoCapture`; `cocurrent-pilot companion`; the bridge serves `cocurrent_finish`. Contract changes: a closed trusted-harness variant of `specs/check-profile.schema.json` (so the reviewed demo profile is approvable through M2), and additive protocol fields (event types, page cursors, `RoomVerification`, presence and contribution per participant, `Data_finish.retained`). Differences from §6/§8.3, each deliberate: blobs live under `<pilot data dir>/collab/<room>/blobs` rather than a separate `COCURRENT_COLLAB_DATA_DIR`; `readCollabRunnerConfig` reads the operator config, but no production entry point constructs room verification (no room can be configured before HD-B); participants gained no `companion_version` or `worktree_ref`, so `Binding.worktreeId` stays null; contributions have only the `required` state, and a row is written at `finish`; selections have no `transfers`; heartbeats are not rate-limited; there is no `pause` operation (M7), so the `paused` exclusion is proven with labelled fixture state; `finish` leaves claims untouched (release and handoff are M7/HD-C); a candidate that excluded a required contribution is `incomplete` evidence even when every check passed (the shared evidence contract refuses `passed` with exclusions), while the runner's own result is stored unchanged; the companion does not send a capture identical to its last accepted one (the 30 s sweep would otherwise dispatch a new candidate every sweep). Corrected after review (`462448e`, `e87437c`): a snapshot must carry an effective intent resolved against the room's revision (`STALE_CONTEXT` otherwise), selection excludes a stale effective intent as `stale_context` whatever a stored manifest claims, and the companion declares the intent's own revision (`intentSpecRevision`), so polling pins never counts as a refresh (§7.11 "snapshots declaring N are refused until the participant refreshes").

### M5 — Serialized per-session delivery and live updates, both clients
- Paths: `packages/adapters/src/session-store.ts` (`node:sqlite` lease and state files per native session, output intent, recovery generation), hooks rewritten onto §7.4, `PreToolUse` hook (port `8be48cf`), bridge `context` with `sessionKey`, `apps/server` delivery read with the stable context separated from the event page (`afterSeq`/`nextCursor`/`headSequence`/`hasMore`/`resync`), session-output (with resets) and ack routes, Codex hook/MCP install output (project-scoped files, documented trust step; nothing global).
- Tests (real processes via the M0 harness): older writer paused inside the lease before stdout, and after completion before its report; the prefetched-stale-reply crash schedule (with a mutation control that omits the output intent); concurrent hooks with the same vector; crash after output before completion; incomparable vector → refetch → labelled reset in a new generation, and a changed `afterSeq` alone never triggering a reset; live holder stopped past the wait bound; companion restart before delivery with two native sessions; session delivery pagination beyond one page; per-session resync and independence.
- Exit: A21-A28, A49-A52, A58, A59, A62 pass (hook-binary and multi-process); native rows remain for M8.
- As built (2026-09-18; evidence in STATE.md "M5"):
  - **Contracts:** `SessionDelivery`, `DeliveryPage`, `SessionOutputReport`, `AckRecord`, `DeliveryFacts` in `Data_status.delivery`, `Input_context.args.sessionKey`, and `message.posted` in `Event.type`.
  - **Server:** migration `0012_collab_session_delivery.sql` (`collab_session_outputs`, `collab_session_resets`, `collab_acks`) and `apps/server/src/collab/delivery.ts`, which serves `GET /pilot/v1/collab/context?afterSeq=&limit=&state=full`, `POST /collab/session-outputs` and `POST /collab/acks`. The delivery read reuses `loadContextSources` + `buildContextBundle`, a new `deliveryTaskAndRoom` in `intents.ts` built on the M3 context path, and `readEventPage`, extended with a server-side relevance filter inside its single statement. `verification.ts` bumps the room revision at candidate bind and at result recording, where `DemoRuntime.recordResult` gained a transaction and a `SelectionSource.recording` hook.
  - **Connector:** `packages/adapters/src/session-store.ts`, and the hooks rewritten onto it: SessionStart forces full state, UserPromptSubmit keeps its blocking contract, and PreToolUse is new, ported from `8be48cf`. The `changes` baseline bookkeeping moved inside the lease. The bridge's `cocurrent_context` takes a `sessionKey`, and `install` gains PreToolUse plus `--client codex`, which writes project files only.
  - **Corrected after the independent review** (`12-M5-INDEPENDENT-REVIEW.md` at `7614c53`; evidence in STATE.md "M5 corrections"): session records keep `confirmedCursor`, and reads start there (G6); a differing binding identity is decided by a fresh read under the lease, and a genuine change's discard commits with the next intent (G7). ACCEPTANCE A63 and A64.
  - **Deliberate differences:** see the clarifications under §7.4. No `transfers`, message or plan storage (M6), and no handoff (M7). `collab_session_outputs` keeps the latest accepted report per session, not a history; `collab_session_resets` is the history of resets. Acknowledgements are stored with no route beyond `POST /collab/acks`; nothing resolves a message.

### M6 — Messages, plan steps, acknowledgements, scope change
- Paths: `apps/server/src/collab/{messages,plan}.ts`, new registry operations, bridge tools, rendering with the data-not-instructions label.
- Tests: audience privacy, rate limit, resolve by addressee only, plan owner-only transitions, `change` shrinking/expanding against concurrent peers, `ack` stored as its own fact, event audience and replay with a direct message.
- Exit: A20 and A29-A31 pass. **A32 depends on M7's pause and resume** (reconciled 2026-09-19): it stays NOT_RUN in M6, and its requirements are unchanged and carried to M7.
- As built (2026-09-19; evidence in STATE.md "M6"):
  - **Contracts first:** `message` (send/resolve), `messages`, `plan` (upsert/set_state) and `ack` in the registry; `Message`, `MessageTo`, `MessageRefs`, `PlanStep`, `MessagesSummary`; `status.messages` and `status.planSteps`; `STALE_OWNER`; `message.resolved` and `plan.updated`. Args are flat objects with an `action` enum and server-checked per-action fields, because a top-level `oneOf` is risky in a native client's tool schema.
  - **Server:** migration `0013_collab_messages_plan.sql`, `apps/server/src/collab/{messages,plan}.ts`, the operation handlers, and `status` additions. Delivery renders a bounded list of the open messages addressed to the reader, plus up to 20 plan steps, in the stable state. `readEventPage` gains the full-state `unlistedMessageIds` filter.
  - **Bridge:** it serves the four tools and leads each labelled answer with its notice.
  - **Rules derived rather than decided** (STATE.md "M6 plan"): a task-role audience is resolved at send time and stored; any addressee resolves; `answered` and `withdrawn` are unused; any owner move among the four plan states is allowed; each participant has at most 50 steps, each titled in at most 200 characters.
  - **Corrected after reviews 14 and 15** (evidence in STATE.md "M6 corrections"):
    - Full-state and resync pages keep retained resolution notices.
    - Message, plan and ack writes validate under the room lock.
    - Plan and status answers carry the teammate-data label.
    - Teammate previews are budgeted together with the mandatory context.
    - A keyed ack is fenced to the bridge's pinned session.
  - **Corrected after review 16** (evidence in STATE.md "M6 budget correction"): the collaboration section is measured whole, and a section with nothing listed is one count line, so near-limit approved context is delivered with one small question.
  - **Corrected after review 17** (evidence in STATE.md "M6 recovery budget"): connector labels are budget-neutral, so a crash at the near limit recovers on the same session, and further notices page there.
  - **Deliberate differences:** no `withdraw` action, no reply-driven `answered` state, and no message retention or deletion policy (messages are kept). A lead who is not a participant has no read surface. After retention prunes their notices, open messages beyond the bounded list survive only as the explicit "N more … not listed" line (or the one-line count when none is listed), not as individual notices.

### M7 — Handoff and recovery
- Paths: `apps/server/src/collab/handoff.ts`, `scopeDigest` use, checkpoint routes, `cocurrent-pilot checkpoint materialize`, pause/resume/leave paths, server and companion restart recovery.
- Blocked: forced release/removal (HD-C).
- Tests: ready handoff; two receivers race (6+ attempts, exactly one winner); stale-owner mutation; blobs missing; object present but wrong working tree; uncommitted checkpoint content via materialize into a new directory; offerer changed scope after offering; verification after transfer through contribution views (offerer leaves, receiver edits after transfer, offerer edits a transferred path); leaving retains the contribution; contributor withdrawal; server restart mid-candidate; companion offline and reconnect.
- Exit: A33-A38, A53-A55 pass; A39 split: the `CLAIMS_HELD` half passes, the forced-release half NOT_RUN until HD-C.
- As built (2026-09-20; evidence in STATE.md "M7"):
  - **Contracts first:** `handoff` (offer), the new `handoff.accept` (accept or decline) and `contribution.withdraw` operations, the extended `pause`, `resume` and `project.leave`, `HandoffOffer`, `ContributionTransfer`, `ContributionWithdrawal`, `status.handoffs`, six error codes and ten event types. `scopeDigest`, `scopeEntries`, `scopeDifference` and `contributionView` live in `@cocurrent/analysis`, not contracts (see §7.8).
  - **Server:** migration `0014_collab_handoff.sql`; `handoff.ts` (offer, readiness, the atomic accept, decline, checkpoint routes), `lifecycle.ts` (pause, leave, own withdrawal, contribution records), resume and the stale-owner checks in `intents.ts` and `plan.ts`, and contribution views, `stale_owner_edit` findings and the required set in `verification.ts`. Open offers render first in the stable collaboration section, only when present, under their own label; `handoff.*` notices are addressed to the offerer and the targets.
  - **Bridge and CLI:** the six tools; `cocurrent-pilot checkpoint materialize` writes only into a new directory outside the worktree and applies no deletion.
  - **Found and fixed:** a run cancelled by the server's own shutdown was stored as the attempt's result, so the restarted owner never ran it again (A37, `d394c8d`).
  - **Rules derived rather than decided** (STATE.md "M7 plan"): readiness order `unavailable` → `superseded` → `available_not_ready` → `ready`; `superseded` is derived for reads, and made durable by the accept that observes it (corrected after review 19, below) or by a new offer; pause is refused while an outgoing offer is open; leaving with nothing admitted retains nothing and is not required; `resume` also re-resolves a stale context for an active participant.
  - **Corrected after review 19** (evidence in STATE.md "M7 review-19 corrections"): a returned scope is restored to the returning owner's view (effective views over immutable transfer history), and an accept that observes a moved checkpoint durably supersedes the offer before refusing.
  - **Corrected after review 20** (evidence in STATE.md "M7 review-20 correction"): effectiveness is decided per covered file path, so a scope change before a hand-back (a broader return, or only part of a subtree) restores exactly the returned files and leaves the rest excluded.
  - **Deliberate differences:** no forced release, removal, third-party withdrawal or room/epoch policy (HD-C and later). After an accepted transfer both sides' earlier snapshots are `stale_intent_revision` until their companions' next capture (at most one 30 s sweep), so the room is briefly `incomplete`. A38's reconnect admits one latest snapshot, but sequence numbers may skip.

### M8 — Packaging, doctor, native acceptance, capacity
- Paths: `packages/adapters` install/doctor output per client, `docs/mcp-collaboration/RUNBOOK.md`, onboarding updates (both copies), rehearsal scripts.
- Tests: native sentinels S1-S5 per client (billable; needs explicit authorization), five-participant capacity run with measured latencies, clean-clone install check, leakage audit.
- Exit: A40-A48 evidence recorded, or explicit NOT_RUN with the exact rehearsal procedure and the reason.
- As built (2026-09-20; evidence in STATE.md "M8 readiness"). **Automatic and isolated readiness only: this is not native acceptance and not production readiness.**
  - **SessionStart correction.** The connector exited 1 when the session store threw `CONTEXT_TOO_LARGE` locally, against its documented exit-0 contract. It now reports that refusal on stderr and exits 0, like the server's typed one, completing no delivery and advancing no cursor. `UserPromptSubmit` still exits 2, `PreToolUse` still defers, the bridge is unchanged.
  - **`doctor`** (`packages/adapters/src/pilot-cli.ts`): read-only, per client, reporting pairing, credential, server, room, room setup, companion presence, Docker, install shape and Codex trust as ok, missing or unknown with one next step each. It creates nothing, starts nothing and states that it cannot tell a test-configured server from a production one. **Corrected after review 23:** installation health is judged by the shape the installer writes - argv parsed from the hook command, interpreter and script both existing files, the script this connector's own CLI, the MCP bridge an existing file of this build; another build's real file is UNKNOWN, and nothing configured is ever executed. Its own wording was corrected too: authenticating stamps this device's `last_seen_at`, which the CLI now says, with **HD-E** open on whether a diagnosis should avoid it. **Corrected after review 24:** an existing file is not a runtime — the interpreter must be this build's own Node (another real `node` is UNKNOWN) — and the Codex table is parsed key by key so only `args` supplies arguments. **Corrected after review 26:** a hook command a shell would refuse (a quote still open at the end) or read differently (a backslash inside quotes before anything but `"`, `\`, `$` or a backquote) yields no arguments, so it is MISSING rather than the installer's four. **Corrected after review 22:** its server check reads `GET /device/me`, not `GET /context/current`, which is a delivery and wrote `pilot_context_deliveries` and `context.delivered` on every diagnosis; and installation health is judged structurally (the command under the right event, running this CLI, ending with that event's subcommand; a runnable MCP entry naming this build's bridge; our own Codex table) instead of by substring.
  - **A47** (`scripts/m8/a47-clean-clone.mjs`): a fresh clone at a SHA, its own dependencies and build, a labelled fixture server from that clone, an isolated HOME, a real pairing approved by a fixture member, both installers twice, backups compared by content, preservation, and a check that the global client files carry no Cocurrent content. **Corrected after review 22:** two labelled cases instead of one permissive check — CASE R, where the companion must refuse an unpinned room and nothing counts as a start, and CASE V, a valid fixture room where the built companion must start, heartbeat and have a save admitted by its own content digest, with `doctor` bracketed by an inventory at all five points.
  - **A46** (`apps/server/test/collab-m8-capacity.capacity.ts`, its own `test:capacity` project and its own disposable database): five participants in five worktrees saving for fifteen minutes with real companions, bridges, PostgreSQL and the Docker runner, measuring save-to-feedback, queue delay, execution, context resolution and output-lease wait with stated timestamp boundaries. **Corrected after review 22:** the workload creates real participant-addressed traffic and compares it by message id against decoded hook output; the lease wait is measured between observed contention and acquisition; each save is bound to its own admitted snapshot; every prepared attempt is reconciled to a stored outcome; and misses, unreached events and post-processing errors are asserted empty, not merely recorded. **Corrected after review 26:** each attempt runs on its own freshly created database (the harness refuses one that holds any table) and must run on an awake host: a sleep or dark wake in the macOS power log over the workload fails it, and the power log over the whole attempt is kept beside the evidence even when the attempt fails. The connector's request deadline now covers the response body as well as the headers. **Corrected after review 27:** a power-log transition is an event column that is exactly Sleep, DarkWake or Wake (`Wake Requests` only schedules one); the upload's answer has the same one deadline; and checkpoint blob bytes are capped by their declared size as they arrive. **Corrected after review 28:** a checkpoint blob's digest is checked (64 lowercase hex characters) before its request is built, so a malformed listing can no longer redirect the authenticated request.
  - **A48** (`apps/server/test/collab-m8-leakage.e2e.ts`): planted synthetic canaries across nine surfaces with positive controls and an allowlist that names exact locations. **Corrected after review 22:** the hook runs asynchronously and its envelope, the addressed message inside it and the durable delivery state are all required (a blocked server used to fail open with exit 0 and the audit passed anyway); hook stdout and stderr and bridge stderr are audited; a dump hit names its table, column and row key; a test-owned pairing secret is audited beside the device credential; and seven negative controls plant a copy where it does not belong and require this audit to reject it.
  - **Native rehearsal prepared, not run:** `docs/mcp-collaboration/RUNBOOK.md` carries A40-A45/S1-S5 with prerequisites, evidence rules, safe stop and the exact authorisation needed. A40-A45 stay NOT_RUN; HD-A to HD-D and U1 to U3 are untouched; the production join policy stays closed.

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
7. Per-native-session output lease on a dedicated `node:sqlite` lease file held across intent, stdout and completion, with a durable output intent and an explicit recovery generation; at-least-once and non-regressing within a generation, never exactly-once; connector output is not client consumption.
8. Delivery selection uses per-session output cursors from the server; an incremental page advances to its safely consumed `nextCursor`, never to the head; transport receipts never select content.
9. Handoff readiness is decided by the server from admitted manifests and scope digests; assembly uses contribution views; the connector never writes into an existing worktree.
10. Finishing, leaving and presence never remove a required contribution; only incorporation, transfer or the contributor's own withdrawal does.
11. The companion is started explicitly by the participant, not by a hook and not as a login service.
12. Direct messages are private to sender, addressee and the designated lead.
13. Claude channels, Codex `queue` and MCP elicitation approval are not used.

### Human decisions that change authority or product behaviour

The rule that only the one designated lead approves specification revisions (R04, D05) and profiles (VERIFICATION.md) is **settled** and is not listed here.

| ID | Open question | Why it is open | Blocks |
|---|---|---|---|
| HD-A | Who appoints and replaces the designated lead for a pilot project? | The rules require one lead but the pilot model has only Product Admin and PM authority, and pilot projects are created by a Product Admin, not by the lead as in the PRD journey. | The appointment path; every real approval (A01, A32). Not M0-M1; not M2's domain logic. |
| HD-B | Rooms: who creates and closes a room, who may join it, and who chooses which already-approved profile and baseline it pins? | Rooms are new. Existing rules assign project-level `configure` and epoch selection to the lead, but say nothing about work sessions. | Room creation/close/join-policy routes; real A01, A03, A04. Not M0-M1; M3-M7 logic proceeds with fixture rooms. |
| HD-C | May anyone other than the contributor forcibly release an absent participant's claims, withdraw its required contribution, or end its participation, and who? | The only documented mechanism is a lead-approved coordination **exception** with identity and expiry (INTENT-LIFECYCLE.md), not revocation. | The forced-release half of A39 and any removal path. Nothing else. |
| HD-D | On which surface does the designated lead approve: browser session (the pilot's existing review precedent) or native interactive confirmation (COMMANDS.md, NOT_TESTED)? | R04: "Native human confirmation must be proven"; DECISIONS.md: "Any unsupported native human-approval path requires a specific user scope decision; no silent model approval or web fallback." Native confirmation is NOT_TESTED on both clients. | The approval route and A01/A02 surface rows. Not the approval transaction logic. |

HD-B, as decided for configuration (CC-012, 2026-12-27): whoever may open rooms gives a room its starting commit, among the commits of the branch the operator's checks file names; the check is the one the approver approved. See docs/company-dashboard/SPEC.md, "Checks".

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
