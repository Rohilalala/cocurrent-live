# Data inventory, retention and model visibility

CC-021, documentation scope. Source revision: `uat` at 94ae486 (migrations 0001-0017). Prepared 2026-10-06.

This is a description of **what the code does today**, not a policy. It lists every durable store, the data in it, who writes and reads it, how long the code keeps it, what has been proposed, and the gap. Nothing in this change deletes, exports or expires data. Retention numbers, deletion/export workflows and blob collection are owner decisions (section 8) and are not implemented.

`apps/server/test/data-inventory.test.ts` keeps this file honest: it fails when a migration adds a table or view that is not listed in section 2, when section 2 lists a table no migration creates, or when a credential verifier column shows up outside the auth modules listed in section 6.

## 1. Legend

**Data classes.** SRC: saved source bytes or manifests. CTX: confidential project context (specifications, knowledge, notes, intents, claims). MSG: free text written by people or agents (messages, threads, reasons). ID: security identity (users, memberships, devices, sessions). CRV: credential **verifier** (a hash or scrypt digest; the credential itself is never stored server side). AUD: audit record (who did what, when). EVT: delivery or event fact (cursors, receipts, replay records). VER: verification input or output. OPS: operational counters and settings.

**Actors.** *Browser* is a signed-in user with a project role (pm, engineer stored as `member`, viewer), a company role (admin, member) or the operator flag (`is_product_admin`). *Device* is a paired connector acting for its owner in one project (`company/access.ts`). Routes are under `/pilot/v1` unless noted.

**Model-visible.** *Push*: delivered into a native session's context automatically by the hooks (`GET /context/current`, `GET /collab/context`, rendered by `apps/server/src/pilot/context.ts` and `apps/server/src/collab/delivery.ts`). *Pull*: returned to an agent only when it calls an MCP tool (`packages/adapters/src/pilot-mcp-server.ts`, `company-tools.ts`, the `specs/commands.json` registry tools). *No*: no device route returns it.

**Proposed retention sources** (none approved, none implemented):

| Key | Source | Proposal |
|---|---|---|
| P-BKP | engineering-library `07-infrastructure/DATA-RETENTION-POLICY.md`, CC-RETENTION-001 v1.0-proposed | Backups only: 7 daily + 4 weekly points, max eligible age 30 days, verified cleanup within 5 more days, deleted-customer copies gone by 35 days after logical deletion |
| P-EVID | engineering-library `08-commercial/SUBSCRIPTIONS-AND-ECONOMICS.md` (Team tier) | 30 days detailed verification results, 90 days compact audit metadata; 2 GB logs/evidence per company |
| P-SRC | same | Current admitted source plus 7 days of unpinned history, 10 GB per company |
| P-FND | `docs/DATA-MODEL.md` (FND-01 proposal) | Events 7 days; superseded source blobs 24 hours after no referenced active evidence; candidate metadata 7 days; approved specification and audit retained |
| P-SES | implemented default | Browser session 12 hours (`COCURRENT_PILOT_SESSION_TTL_HOURS`) |

P-SRC (7 days) and P-FND (24 hours) disagree on source history, and P-FND (events 7 days) has no counterpart in P-EVID. Section 8 lists that as decision D1.

## 2. PostgreSQL

Every table and view the migrations create, in migration order. "Indefinite" means the code has no delete or expiry path for the rows; growth is unbounded. Readers name the module and the route family; role checks are `resolveAccess` + `can` in `company/access.ts` or `resolveProjectActor` in `pilot/project-routes.ts`.

### 2.1 Migration harness and verification core (0001-0004)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `cocurrent_migrations` | Applied version, filename, checksum (OPS) | `migrate.ts:200` at startup | `migrate.ts`, `/readyz` | Indefinite (by design) | Keep | No |
| `projects` | Verification scope id per room, lead id, revisions (OPS) | `company/rooms.ts` on room creation | Foreign-key parent of 0002-0004 | Indefinite | Keep while room exists | No |
| `attempts` | Attempt id, candidate digest, ordinal, request id/digest (VER) | `attempts.ts` | `dispatch.ts`, `collab/verification.ts`, `collab/delivery.ts` | Indefinite; `ON DELETE RESTRICT` everywhere | P-FND 7 d / P-EVID 30 d | Push: attempt id and status only |
| `project_attempt_cursor` | Counter and current-attempt pointer (OPS) | `attempts.ts` | same as above | Indefinite (one row per scope) | Keep | No |
| `runner_jobs` | Full resolved RunnerJob JSONB: participants, manifest hashes, profile (VER) | `dispatch.ts` | `dispatch.ts`, `collab/verification.ts` | Indefinite | P-EVID 30 d | No |
| `pending_dispatches` | Prepared-dispatch marker (OPS) | `dispatch.ts` | `dispatch.ts` | Indefinite: the consuming worker that would delete rows is not built | Delete on consume | No |
| `session_snapshots` | Admitted manifest JSONB (paths, sizes, sha256 of every saved file) and the **absolute `blobs_dir` path** (SRC) | `collab/transport.ts` (`/rooms/:id/snapshots`), `demo-runtime.ts` | `collab/verification.ts`, `collab/handoff.ts`, `collab/lifecycle.ts`, `demo-runtime.ts`, `service.ts` | Indefinite; referenced by contributions, views and handoffs | P-SRC 7 d unpinned / P-FND 24 h | No |
| `attempt_results` | Raw runner result JSONB including **unredacted, size-capped stdout/stderr** (`apps/runner/src/demo-runner.ts:112`), analysis projection (VER) | `demo-runtime.ts:1126` | `collab/verification.ts` (checks only), `collab/delivery.ts` (status only), `demo-runtime.ts` | Indefinite | P-EVID 30 d detailed, 90 d compact | Push: status and check results; raw logs **No** on the pilot path (`verification.ts:821` replaces them with a `runner://` pointer). The demo server's `/demo/status` returns the raw result. |

### 2.2 Pilot identity, knowledge and files (0005-0007, 0016, 0017)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `pilot_users` | Username, display name, scrypt `password_hash`, operator flag, `disabled_at` (ID, CRV) | `pilot/routes.ts` (`POST /users`), `company/operator.ts`, `pilot-bootstrap-cli.ts` | Most modules for names; hash only in `pilot/auth.ts`, `pilot/routes.ts`, `company/operator.ts` | Indefinite; disable is a flag, no delete | None proposed | Pull: own username and display name (`cocurrent_pilot_identity`, `GET /device/me`). Hash **No** |
| `pilot_organizations` | Company name, creator (ID) | `pilot/routes.ts` (`POST /organizations`) | `company/*`, `pilot/*` | Indefinite | None proposed | Pull: name (`GET /device/me`) |
| `pilot_projects` | Project name, `context_revision` (CTX) | `pilot/routes.ts`, `pilot/project-routes.ts`, `company/teams.ts`, `company/settings-routes.ts` | most modules | Indefinite | None proposed | Push: project id and context revision (bundle header); pull: name |
| `pilot_membership_records` | Project membership: authority, task role, generation, `removed_at`/`removed_by` (ID, AUD) | `company/members.ts`, `pilot/routes.ts` (through the view) | `company/rooms.ts`; everything else reads the view | Indefinite; removal is a soft mark (0016) so history keeps its references | Keep while referenced | Push: own task role |
| `pilot_memberships` (view) | Current members of `pilot_membership_records` | writes pass through to the table | 16 modules (auth, delivery, approver, rooms...) | n/a | n/a | as above |
| `pilot_sessions` | Browser session `token_sha256`, expiry, revocation (ID, CRV) | `pilot/routes.ts:290` login, `pilot/auth.ts:219` touch, `company/operator.ts` revoke | `pilot/auth.ts` | Expires after 12 h (P-SES, `routes.ts:288`); **expired and revoked rows are never deleted** | P-SES + purge | No |
| `pilot_devices` | Device name, `credential_sha256`, last seen (written at most once a minute), revocation (ID, CRV) | `pilot/routes.ts:960` claim, `pilot/auth.ts`, `company/operator.ts` | `pilot/auth.ts`, `company/review.ts`, `pilot/project-routes.ts` | Indefinite; revoked rows kept | None proposed | Pull: own device id and name (`GET /device/me`). Verifier **No** |
| `pilot_device_pairings` | Human user code, `poll_secret_sha256`, approver (ID, CRV) | `pilot/routes.ts:837`, `company/operator.ts` | `pilot/routes.ts` | Expires 600 s after creation (`routes.ts:807`, derived from `expires_at`); **rows never deleted** | Purge after expiry | No |
| `pilot_knowledge_revisions` | Imported knowledge graph JSONB, publisher (CTX, AUD) | `pilot/project-routes.ts` (`POST .../knowledge`) | `pilot/project-routes.ts`, `pilot/context.ts` | Indefinite, append-only by convention | P-FND: retained | Push, only while no specification is approved |
| `pilot_notes` | Note title and body, audience, author authority, who retired it and when (CTX, MSG) | `pilot/project-routes.ts`, `pilot/proposal-routes.ts`, `company/sharing.ts` | `pilot/context.ts` via `loadContextSources` (`project-routes.ts:265`), `company/sharing.ts`, `company/teams.ts` | Indefinite; no delete route (a PM retires a note: it leaves delivery and the lists, the row stays) | None proposed | Push (when `sharing.deliverToSessions` and not retired), whole, by reference, or counted as left out for space |
| `pilot_files` | Upload metadata: filename, sha256, `storage_name`, visibility, audience (CTX) | `pilot/project-routes.ts` (`POST .../files`, `.../share`) | `pilot/project-routes.ts`, `pilot/context.ts` | Indefinite; no delete route; bytes on disk (section 3.1) | None proposed | Push: shared files as a 1,200-character excerpt. Pull: whole file via `cocurrent_pilot_file` for the uploader's own private files and shared files in audience |
| `pilot_context_deliveries` | Issued bundle hash, task role, revision, generation per device (EVT) | `pilot/project-routes.ts` | `pilot/project-routes.ts` | Indefinite (one row per distinct bundle per device) | P-FND 7 d | No |
| `pilot_session_activity` | Device, opaque session key, client name, lifecycle timestamps, prepared bundle (EVT) | `pilot/project-routes.ts` (`POST /sessions/events`) | `pilot/project-routes.ts` (dashboard presence) | Indefinite | P-FND 7 d | No |
| `pilot_activity` | Project audit log: action, actor, subject, scalar `detail` (AUD) | `recordActivity` (`pilot/routes.ts:783`), called from 9 modules | `pilot/project-routes.ts`, `company/overview.ts`, `company/knowledge.ts` | Indefinite | P-EVID 90 d compact audit | No |
| `pilot_rate_limits` | Fixed-window counters keyed by bucket (OPS) | `pilot/auth.ts` | `pilot/auth.ts` | Deleted on the next success for that bucket (`auth.ts:153`); otherwise **kept forever** | Purge after window | No |
| `pilot_proposals` | Knowledge change request: text, rationale, questions, review mirror (CTX, MSG) | `pilot/proposal-routes.ts` | `pilot/proposal-routes.ts` | Indefinite | None proposed | Device-readable (`GET .../proposals`, own proposals unless PM) but no MCP tool wraps it |
| `pilot_proposal_reviews` | Every review decision and reason (AUD, MSG) | `pilot/proposal-routes.ts` | `pilot/proposal-routes.ts` | Indefinite, append-only | P-FND: audit retained | As above (review mirror on the proposal) |

### 2.3 Rooms, specifications and verification (0008-0014)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `collab_rooms` | Title, state, pins (epoch, base commit, profile), revision, event floor (CTX, OPS) | `collab/*`, `company/rooms.ts` | 15 modules | Indefinite; close is a state | Keep | Push |
| `collab_events` | Room event log: type, audience, 240-char summary, payload (EVT) | `collab/events.ts` | `collab/events.ts`, `collab/delivery.ts` | **Indefinite in practice.** `pruneEvents` (`collab/events.ts:195`) deletes below a floor, but nothing outside tests calls it | P-FND 7 d | Push: relevant summaries, at most 20 per page |
| `collab_request_ledger` | Replay identity and the **stored response JSONB** per device request (EVT) | `collab/ledger.ts` | `collab/ledger.ts` | 7-day TTL (`ledger.ts:8`) applied lazily: an expired row is ignored and deleted only when the same key is reused; otherwise it stays | 7 d + purge | Pull: a replay returns the earlier response to the same device |
| `collab_project_leads` | Current designated approver per project (ID) | `company/approver.ts` | 8 modules | Row replaced or deleted (`approver.ts:49`, `:137`); history in `collab_lead_appointments` | Keep | No (decides what the lead may read) |
| `collab_spec_proposals` | Proposed graph JSONB, source manifest, digest, rejection reason (CTX, AUD) | `collab/spec.ts` | `collab/spec.ts`, `company/review.ts`, `company/overview.ts`, `company/threads.ts` | Indefinite; a trigger forbids delete (0009) | P-FND: retained | Pull (`cocurrent_spec_review`) |
| `collab_spec_revisions` | Approved graph JSONB, approver, approval surface/session (CTX, AUD) | `collab/spec.ts` | `collab/spec.ts`, `company/*` | Indefinite; trigger forbids update and delete | P-FND: retained | Push (active revision), pull (`cocurrent_collections`, `cocurrent_record`) |
| `collab_check_profiles` | Check commands, limits, approval (VER) | `collab/spec.ts` | `collab/spec.ts`, `collab/verification.ts` | Indefinite; trigger forbids delete | Keep | No |
| `collab_participants` | Device-to-room binding, state, heartbeat (ID, EVT) | `collab/*` | 11 modules | Indefinite; finish/leave is a state | Keep while room exists | Push |
| `collab_intent_requests` | Every define/change/resume/transfer request JSONB and outcome (CTX, AUD) | `collab/intents.ts`, `collab/handoff.ts` | `collab/intents.ts`, `company/rooms.ts` | Indefinite | P-FND: audit retained | Pull: latest request per participant (`collab/intents.ts:878`) |
| `collab_intents` | Effective scope: tasks, contracts, planned paths, interfaces, 2,000-char summary (CTX) | `collab/intents.ts`, `collab/handoff.ts` | 6 modules | Indefinite (one row per participant) | Keep while room exists | Push |
| `collab_claims` | Path/contract/symbol claims, release reason (CTX) | `collab/intents.ts`, `collab/handoff.ts`, `collab/lifecycle.ts`, `company/rooms.ts` | same plus `collab/messages.ts` | Indefinite; release is a state | Keep while room exists | Push (active claims) |
| `collab_contributions` | Retained final snapshot pointer, transfers, withdrawals (SRC refs, VER) | `collab/lifecycle.ts`, `collab/handoff.ts`, `collab/verification.ts` | `collab/delivery.ts`, `collab/lifecycle.ts`, `collab/verification.ts` | Indefinite; pins snapshots and blobs | Pinned (P-SRC) | Push: retained session and sequence |
| `collab_candidate_selections` | Required/included/excluded contributions per attempt (VER) | `collab/verification.ts` | `collab/verification.ts`, `collab/delivery.ts` | Indefinite | P-EVID 30 d | Push: exclusions |
| `collab_transport_receipts` | Companion persisted-through cursor (EVT) | `collab/transport.ts` | `collab/delivery.ts` | Indefinite (one row per participant) | Keep while room exists | No |
| `collab_session_outputs` | What a connector last wrote to one native session: vector, bundle hash, cursor (EVT) | `collab/delivery.ts` (`POST /collab/session-outputs`) | `collab/delivery.ts` | Indefinite (one row per device and session key) | P-FND 7 d | No |
| `collab_session_resets` | Every accepted reset with reason (EVT, AUD) | `collab/delivery.ts` | `collab/delivery.ts` | Indefinite, append-only | P-FND 7 d | No |
| `collab_acks` | Agent acknowledgements: cursor, bundle hash, message ids (EVT) | `collab/messages.ts` (`POST /collab/acks`) | `collab/delivery.ts` | Indefinite, append-only | P-FND 7 d | No |
| `collab_messages` | Task-scoped message body (2,000 chars), refs, state (MSG) | `collab/messages.ts` | `collab/messages.ts` | Indefinite | None proposed | Push: bounded preview to addressees; pull: whole body (`cocurrent_messages`). The dashboard room view never shows bodies |
| `collab_plan_steps` | Participant plan steps (CTX) | `collab/plan.ts`, `collab/handoff.ts` | `collab/plan.ts`, `collab/handoff.ts` | Indefinite | Keep while room exists | Push |
| `collab_handoffs` | Offer: claims, scope paths, 2,000-char summary, checkpoint snapshot pins (CTX, SRC refs) | `collab/handoff.ts`, `collab/lifecycle.ts` | same plus `company/rooms.ts` | Indefinite; pins the checkpoint snapshot | Pinned while open | Push: offer summary. Checkpoint bytes go to the receiver's CLI (`checkpoint materialize`), not to a tool result |
| `collab_contribution_views` | Snapshot with removed scopes, re-hashed (SRC refs, VER) | `collab/verification.ts` | `collab/verification.ts` | Indefinite | P-SRC | No |

### 2.4 Company dashboard (0015)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `pilot_company_members` | Company role, added by (ID) | `company/members.ts`, `company/operator.ts`, `pilot/routes.ts` | `company/*`, `pilot/routes.ts` | **Hard-deleted** when a person is removed from the company (`members.ts:243`) | n/a | No |
| `pilot_teams` | Team tree: name, parent, position (ID) | `company/teams.ts` | `company/teams.ts`, `company/sharing.ts`, `company/settings-routes.ts` | Hard-deleted on team removal (`teams.ts:231`) | n/a | No |
| `pilot_team_members` | Person-to-team placement (ID) | `company/teams.ts`, `company/members.ts` | `company/teams.ts`, `company/members.ts`, `company/sharing.ts` | Hard-deleted on team or company removal (`teams.ts:229`, `:269`; `members.ts:239`) | n/a | No |
| `pilot_team_managers` | Team managers (ID) | `company/teams.ts`, `company/members.ts` | `company/teams.ts`, `company/members.ts`, `company/settings-routes.ts` | Hard-deleted likewise (`teams.ts:230`, `:321`; `members.ts:235`) | n/a | No |
| `pilot_project_access_requests` | Requested role, 500-char message, decision (ID, MSG) | `company/members.ts` | `company/members.ts`, `company/overview.ts` | Indefinite; decided rows kept | None proposed | No |
| `pilot_settings` | Settings JSONB per company/project/team/user (OPS) | `company/settings-routes.ts` | `company/access.ts`, `company/sharing.ts`, `pilot/project-routes.ts`, settings routes | Indefinite (current value) | Keep | No (it gates what is delivered) |
| `pilot_settings_history` | Before/after JSONB, changed by (AUD) | `company/settings-routes.ts` | `company/settings-routes.ts` | Indefinite, append-only | P-EVID 90 d audit | No |
| `collab_lead_appointments` | Approver appointment history (AUD) | `company/approver.ts` | `company/approver.ts` | Indefinite, append-only | P-FND: audit retained | No |
| `collab_spec_documents` | **Reference document full text**, up to 256 KiB, content-addressed (CTX) | `company/drafts.ts`, `company/knowledge.ts` | `company/drafts.ts`, `company/routes.ts` | Indefinite; trigger forbids update and delete | P-FND: retained with the revision that cites it | Pull (`cocurrent_record`, `cocurrent_search`) |
| `collab_spec_drafts` | Editable graph JSONB, author (CTX) | `company/drafts.ts`, `company/knowledge.ts` | `company/drafts.ts`, `company/review.ts`, `company/threads.ts` | Indefinite; discard is a state | None proposed | Pull (`cocurrent_draft`, author only) |
| `pilot_threads` | Conversation title and subject ref (MSG) | `company/threads.ts` | `company/threads.ts`, `company/overview.ts` | Indefinite | None proposed | Pull (`cocurrent_threads`, read only); never pushed |
| `pilot_thread_messages` | Message body, 8,000 chars (MSG) | `company/threads.ts` | `company/threads.ts`, `company/overview.ts` | Indefinite | None proposed | Pull (`cocurrent_threads`, `cocurrent_search`) |
| `pilot_thread_reads` | Last-read timestamp per person (EVT) | `company/threads.ts` | `company/threads.ts`, `company/overview.ts` | Indefinite | None proposed | No |
| `pilot_operator_actions` | Operator support act, actor, target (AUD) | `company/operator.ts`, `pilot/routes.ts` | `company/operator.ts` (company admins and operator) | Indefinite | P-EVID 90 d audit | No |

## 3. Files on the server host

All under `COCURRENT_PILOT_DATA_DIR` (absolute path required, `pilot/config.ts`; `/var/lib/cocurrent/pilot` on the `uploads` named volume in `infra/compose.product.yaml`) or the operator runner configuration.

### 3.1 Uploaded files

`<dataDir>/files/<uuid>.bin`, mode 0600 in a 0700 directory (`pilot/files.ts:113-134`). Plain text, Markdown or JSON, at most 256 KiB each (`PILOT_FILE_LIMITS`). Written by `POST /projects/:id/files`; read by the download route, `cocurrent_pilot_file` and the context builder. **No delete path.** A file row and its bytes live forever. No aggregate quota.

### 3.2 Room blob store (CR-06)

`<dataDir>/collab/<room project id>/blobs/<sha256>` (`collab/transport.ts:56`). Written by `PUT /rooms/:roomId/blobs/:sha256` (`transport.ts:347-366`) through `storeBlob` (`transport.ts:108`): exclusive create, 0600, 1 MiB per body (`MAX_BLOB_BYTES`, `transport.ts:41`). Each blob is a saved source file (SRC). It is written **before** any manifest references it. The 20 MiB overlay cap (`MAX_OVERLAY_BYTES`) applies to one snapshot, not to the store. Read by snapshot admission, the runner (through `session_snapshots.blobs_dir`) and the handoff checkpoint route (`collab/handoff.ts:1174`).

Current retention: **never collected.** Nothing deletes a blob, referenced or not. Unreferenced uploads are not detected, and the store has no per-project, per-device or aggregate quota. This matches CR-06 (engineering-library `05-review/CODE-REVIEW.md`). One correction to CR-06's wording: "existing event pruning" refers to `pruneEvents`, a function only tests call; no running job prunes events either.

### 3.3 Runner private area (when a runner is configured)

`<privateRoot>/<attemptId>/` (`collab/verification.ts:1079`) holds `private.git` (a private Git object store with the imported baseline and one commit per admitted snapshot, `apps/runner/src/demo-runner.ts:627-628`), `admit-<n>.index` files and `candidate-<attemptId>/`, the materialized candidate tree (up to 2,000 files and 64 MiB, `demo-runner.ts:716`). Containers are removed after each run (`docker rm -f`, `demo-runner.ts:476`, `:496`). **The private Git store, index files and candidate tree are never removed.** `baselineRepository` and `trustedRoot` are operator inputs, read only.

The shipped `pilot-serve-cli.ts` wires no runner (`COCURRENT_COLLAB_RUNNER_CONFIG` is read only by test harnesses), so in the product compose stack every room is `setup_required` and this area stays empty. It grows once per attempt as soon as a runner is wired.

## 4. Files on a participant's machine

Root: `COCURRENT_PILOT_HOME`, default `~/.config/cocurrent/pilot` (`packages/adapters/src/pilot-client.ts:90`), directories 0700.

| Path | Data (class) | Writer | Current retention | Model-visible |
|---|---|---|---|---|
| `credentials/<deviceId>.cred` | **Device credential** in clear, 0600 (secret) | `pilot-cli.ts:232` at pairing claim | Deleted by `cocurrent-pilot logout` (`pilot-cli.ts:363`); the device stays valid server side until revoked | No: read only to build the `Authorization` header (`pilot-mcp-server.ts:127`, `pilot-cli.ts`) |
| `bindings.json` | Workspace path, origin, project, device id, credential file path (ID) | `pilot-cli.ts` | Entry removed by logout | No |
| `sessions/<digest>.json` | Per native session: bundle hash, item fingerprints (16-hex digests, not bodies) (EVT) | `pilot-client.ts:429` | **Never deleted** | No |
| `state/<binding digest>/sessions/<key digest>/state.sqlite`, `lease.sqlite`, `checkpoint.stamp` | Committed and pending output records (vector, bundle hash, cursor) (EVT) | `packages/adapters/src/session-store.ts:121` | **Never deleted** | No |
| `state/<binding digest>/transport.sqlite` | Companion: `binding`, `reservations` (sequence, state, **full manifest JSON**, server outcome), `inbox` (every paged room event), `cursor` (SRC metadata, EVT) | `apps/companion/src/store.mjs` | Only unsent reservations are deleted (`store.mjs:105`); accepted manifests and the **inbox grow forever** | No |
| `state/<binding digest>/blobs/<sha256>` | Captured bytes of every saved source file (SRC) | `apps/companion/demo/index.mjs:113` | **Never deleted** | No (the agent already has the worktree) |
| Hook and MCP configuration in the worktree (`.claude/settings.json`, `.mcp.json`, `.codex/hooks.json`, skill file) and `*.cocurrent-backup-<stamp>` copies | Commands and paths, no credential | `pilot-cli.ts:654`, `:726-754`, `:1338-1366` | Kept until the user removes them | The skill file is model-visible by design |
| Directory from `checkpoint materialize --into` | A handoff's in-scope source files (SRC) | `pilot-cli.ts:1781-1785` | Kept; new directory per run | Yes if the agent opens it |

## 5. Logs

| Emitter | Destination | Content | Current retention |
|---|---|---|---|
| Coordination API (`apps/server/src/index.ts:7`, `logger: true`) | stdout | Fastify request log: method, URL, status, duration, request id; never a body (`server.ts:53`) | Whatever the process supervisor keeps |
| Pilot server (`pilot-serve-cli.ts`, `createOperability` in `operability.ts`, CC-016) | stdout (JSON lines only), stderr (start-up lines, scheduler events) | One line per request: UTC time, release id, request id, route template, method, status, duration, error code; errors as their code or name only; other messages only when a short plain phrase. Never a raw URL, query, header, body, credential, path, host name or pid (`test/operability.integration.ts`, `test/operability.test.ts`). Scheduler events: ids and states | same |
| Pilot metrics (operator listener `GET /metrics`, `operability.ts`) | Pulled by the operator's scraper from `COCURRENT_OPERATOR_PORT` only | Host-wide counts, durations, gauges; labels are route templates, methods, statuses, error codes, check names, presence, exclusion reasons, release id. No ids | In process memory until restart; the scraper's own retention |
| Synthetic probe (`probe-cli.ts`) | stdout | Step names, outcomes, status codes, durations, run time. Never the origin or credential | Wherever the operator writes it |
| Product compose stack (`infra/compose.product.yaml`) | Docker json-file driver | Container stdout/stderr | **No `logging:` limits, so Docker's default keeps everything**; `docs/SECURITY.md` asks for size rotation |
| Companion (`apps/companion/src/companion.mjs`) | stderr, one JSON line per event | Ids, sequences, reasons; no bodies or credentials (`apps/companion/src/AGENTS.md`) | Terminal or the launcher's capture |
| Hooks (`pilot-cli.ts`) | stderr | `cocurrent: update deferred (<code>)` style lines | Native client's own transcript |
| Runner output | `attempt_results.result` (section 2.1) | Candidate stdout/stderr, capped by the profile's `maxOutputBytes`, **not redacted** | Indefinite |

## 6. Model-visible context and secrets

**What a session receives automatically (push).** `GET /pilot/v1/context/current` builds a bundle from `loadContextSources` (`pilot/project-routes.ts:265`) through the pure builder in `pilot/context.ts`: the active approved revision (`company/delivery.ts`) or, before any approval, the latest knowledge revision; notes; and 1,200-character excerpts of **shared** files. Private uploads are never passed to the builder. `GET /pilot/v1/collab/context` (`collab/delivery.ts`) adds room state: participants, intents, active claims, plan steps, open handoff offers, retained contributions, candidate status and exclusions, bounded previews of open messages addressed to the reader, and up to 20 event summaries. Budget: 10,000 characters (`DELIVERY_TEXT_BUDGET`). Runner logs are replaced by a `runner://` pointer (`collab/verification.ts:821`). Thread text and access-request messages are never pushed.

**What an agent can fetch (pull).** Any route a device credential may call through the MCP tools: shared files and the uploader's own private files whole, reference documents, drafts it authored, proposals, threads, messages, rooms. All are scoped by `resolveAccess` + `can` to the device owner's role in one project.

**Secrets stay out, source-level check.** The server stores only verifiers: `pilot_users.password_hash` (scrypt), `pilot_sessions.token_sha256`, `pilot_devices.credential_sha256`, `pilot_device_pairings.poll_secret_sha256`. Today these columns are named in exactly four server files: `pilot/auth.ts`, `pilot/routes.ts`, `company/operator.ts`, `pilot-bootstrap-cli.ts`. None is named in the delivery builders (`pilot/context.ts`, `collab/delivery.ts`, `company/delivery.ts`), and the server source has no `SELECT *` on an identity table. On the participant machine, `readSecretFile` (the only reader of the stored device credential) is called only from `pilot-cli.ts` and `pilot-mcp-server.ts`, to build the request header. `apps/server/test/data-inventory.test.ts` pins all of this: a new file naming a verifier column, a builder naming one, or a new credential reader fails the test and needs a review.

**What this check does not cover.** Text people or agents write (notes, files, messages, threads, reference documents, spec graphs, handoff summaries) is delivered or returned **verbatim, with no secret scanning**. If someone pastes a token into a note, sessions receive it. Source admission refuses `.git`, `.env*` and similar paths (`collab/transport.ts:186`, `test/transport-exclusion.test.ts`), but saved file **contents** are not scanned. CC-004 (credential exclusion) is a separate, unmerged branch.

## 7. Backups

`infra/backup.sh` (CC-015, [BACKUP.md](BACKUP.md)) captures the database and the whole upload volume in one pause of the pilot and restores them together, at the same absolute layout. `infra/server-readiness.md` §4 and §6a measured why: `session_snapshots.blobs_dir` stores an absolute path, so a database-only dump is insufficient. Nothing schedules a backup, ships it off the host or expires it. Proposed retention is P-BKP (CC-RETENTION-001), which also requires restores to re-apply current deletion records before access: a restore re-applies the revocation and removal marks of the current database (BACKUP.md lists which) and holds closed without them. No deletion ledger exists, so deletions (no workflow exists) and decisions taken between the last backup and a total loss leave nothing a restore could re-apply.

## 8. Gaps and owner decisions

| # | Gap (current code) | Store | Owner decision needed |
|---|---|---|---|
| G1 | Room blobs are never collected and have no aggregate quota (CR-06) | §3.2 | D1, D3 |
| G2 | Uploaded files and their rows are never deleted; no quota | §3.1, `pilot_files` | D1, D2 |
| G3 | Event pruning exists only as a function; no job calls it, so `collab_events` grows forever | `collab_events` | D1 (event days) |
| G4 | Expired rows are never purged: sessions, device pairings, request ledger, rate-limit buckets | §2.2, §2.3 | D4 (purge cadence; low risk, no customer content) |
| G5 | Runner private Git store, index files and candidate trees are never removed | §3.3 | D1 (scratch lifetime), D3 |
| G6 | Verification evidence (`attempt_results`, `runner_jobs`, selections) has no expiry and raw logs are unredacted | §2.1, §2.3 | D1 (P-EVID 30/90 d?), D6 |
| G7 | Participant-side state (companion inbox, manifests, blob copies, session files) is never cleaned, and logout leaves it behind | §4 | D5 |
| G8 | No deletion workflow: no route deletes a user, project, company, note, file, message or thread. User removal is a disable flag; membership removal is a soft mark. Several tables forbid delete by trigger | all | D2 |
| G9 | No export workflow for a company or project | all | D2 |
| G10 | Container logs have no size limit in the product compose file | §5 | D4 |
| G11 | No scheduled or off-host backup and no deletion ledger for restores to re-apply (P-BKP prerequisite); `infra/backup.sh` re-applies only the current database's revocation marks | §7 | D7 |
| G12 | Human-written context is model-visible verbatim with no secret scanning | §6 | D6 |
| G13 | Audit tables (`pilot_activity`, `pilot_settings_history`, `pilot_operator_actions`, reviews, appointments) have no access-review or retention rule | §2 | D2, D1 (90 d compact?) |

| # | Decision | Options seen in the sources |
|---|---|---|
| D1 | Retention days per class: events, source snapshots/blobs (unpinned), verification detail, compact audit | P-FND (events 7 d, blobs 24 h after unreferenced, candidates 7 d) vs P-SRC/P-EVID (source 7 d, detail 30 d, audit 90 d). They conflict on source history |
| D2 | Deletion and export workflow: who may ask (company admin, operator), what is deleted versus tombstoned, how immutable approved revisions and documents (trigger-protected) are handled, receipts | None specified; CC-RETENTION-001 §4-5 assume a logical-deletion timestamp and closure receipt exist |
| D3 | Blob GC rule: what counts as a reference (latest snapshot per session, retained contributions, open handoffs, current and evidenced candidates), dry-run first, operator authorization | CR-06 repair and `docs/DATA-MODEL.md`: reference-aware, transactional, dry-run, explicit operator authorization |
| D4 | Purge cadence for expired auth rows and the Docker log size limit | Not proposed anywhere |
| D5 | Whether the CLI cleans participant-side state on logout or leave | Not proposed |
| D6 | Redaction of runner output and any secret scanning of human-written context | `PRIVACY-AND-CUSTOMER-HOSTED-DEPLOYMENT.md` §3: "redact known patterns, minimize retention" |
| D7 | Adopt CC-RETENTION-001; choose the off-host destination and schedule for the consistent DB+blob backup (built, CC-015); build a deletion and revocation ledger kept outside the database | P-BKP, still `PROPOSED_NOT_IMPLEMENTED` |

Until those decisions are made, the code keeps everything listed above, and this document is the record of that.
