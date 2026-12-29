# Data inventory, retention and model visibility

CC-021, documentation scope. Source revision: `uat` at 5a7312f (migrations 0001-0019), plus the capture columns of 0020 (PR #42) and migration 0021. Prepared 2026-10-06, corrected 2026-12-24.

This is a description of **what the code does today**, not a policy. It lists every durable store, the data in it, who writes and reads it, how long the code keeps it, what has been proposed, and the gap. **The server itself deletes none of the data below, and nothing runs on a schedule.** One operator command expires old source snapshots, their blobs, raw runner output and dead housekeeping rows, only when run with `--apply` (section 7b); another deletes a project, company or person with 30 days to undo (section 7c). Nothing deletes uploaded files or notes, however old they are. Retiring a note or removing a person leaves the rows. No retention period has been decided for customers: every period marked Proposed is a proposal and no promise; the command's 30 days is a default the operator chooses to run, not a promise. An operator can export a project, company or person (section 7a). Retention numbers, a deletion workflow and blob collection are owner decisions (section 8) and are not implemented.

`apps/server/test/data-inventory.test.ts` keeps this file honest: it fails when a migration adds a table or view that is not listed in section 2, when section 2 lists a table no migration creates, when the columns a migration leaves on any table differ from section 2a, or when a credential verifier column shows up outside the auth modules listed in section 6.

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
| `cocurrent_deletions` | Which project, company or person is marked deleted, when, undone, purged; ids, times and stored file names (random) still to remove (AUD) | `delete-cli.ts`, `infra/backup.sh` on a restore | the views of 0022, `pilot-serve-cli.ts`, `delete-cli.ts` | Indefinite (by design: it keeps a purged thing hidden and lets a restore purge again) | Keep | No |
| `projects` | Verification scope id per room, lead id, revisions (OPS) | `company/rooms.ts` on room creation | Foreign-key parent of 0002-0004 | Indefinite | Keep while room exists | No |
| `attempts` | Attempt id, candidate digest, ordinal, request id/digest (VER) | `attempts.ts` | `dispatch.ts`, `collab/verification.ts`, `collab/delivery.ts` | Indefinite; `ON DELETE RESTRICT` everywhere | P-FND 7 d / P-EVID 30 d | Push: attempt id and status only |
| `project_attempt_cursor` | Counter and current-attempt pointer (OPS) | `attempts.ts` | same as above | Indefinite (one row per scope) | Keep | No |
| `runner_jobs` | Full resolved RunnerJob JSONB: participants, manifest hashes, profile (VER) | `dispatch.ts` | `dispatch.ts`, `collab/verification.ts` | Indefinite | P-EVID 30 d | No |
| `pending_dispatches` | Prepared-dispatch marker (OPS) | `dispatch.ts` | `dispatch.ts` | Indefinite: the consuming worker that would delete rows is not built | Delete on consume | No |
| `session_snapshots` | Admitted manifest JSONB (paths, sizes, sha256 of every saved file) and the **absolute `blobs_dir` path** (SRC) | `collab/transport.ts` (`/rooms/:id/snapshots`), `demo-runtime.ts` | `collab/verification.ts`, `collab/handoff.ts`, `collab/lifecycle.ts`, `demo-runtime.ts`, `service.ts` | Until the operator expiry (§7b, 30 days default); latest and referenced ones indefinitely | P-SRC 7 d unpinned / P-FND 24 h | No |
| `attempt_results` | Runner result JSONB, analysis projection (VER). A check that ran and did not pass keeps at most 32 KB of **what it printed**, cleaned (`result.output`, [SECURITY.md](SECURITY.md) "A check's output"), and a conflict the clashing paths. Rows written before that hold unredacted stdout/stderr in `result.logs`, which no route shows | `demo-runtime.ts:1126` | `collab/verification.ts` (checks only), `collab/delivery.ts` (status only), `demo-runtime.ts` | Indefinite; output until the operator expiry (§7b) | P-EVID 30 d detailed, 90 d compact | Push: status and check results, never output. Pull: `status` gives the cleaned output to a PM's or engineer's session. The demo server's `/demo/status` returns its raw result. |

### 2.2 Pilot identity, knowledge and files (0005-0007, 0016, 0017)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `pilot_users` | Username, display name, scrypt `password_hash`, operator flag, `disabled_at` (ID, CRV) | `pilot/routes.ts` (`POST /users`), `company/operator.ts`, `pilot-bootstrap-cli.ts` | Most modules for names; hash only in `pilot/auth.ts`, `pilot/routes.ts`, `company/operator.ts` | Indefinite; disable is a flag, no delete | None proposed | Pull: own username and display name (`cocurrent_pilot_identity`, `GET /device/me`). Hash **No** |
| `pilot_organization_records` | Company name, creator (ID) | `pilot/routes.ts` (`POST /organizations`) | `company/*`, `pilot/*` | Indefinite | None proposed | Pull: name (`GET /device/me`) |
| `pilot_organizations` (view) | The rows of `pilot_organization_records` without deleted companies (migration 0022) | writes pass through to the table | every server query; the operator commands and `infra/backup.sh` read the table | n/a | n/a | as above |
| `pilot_project_records` | Project name, `context_revision` (CTX) | `pilot/routes.ts`, `pilot/project-routes.ts`, `company/teams.ts`, `company/settings-routes.ts` | most modules | Indefinite | None proposed | Push: project id and context revision (bundle header); pull: name |
| `pilot_projects` (view) | The rows of `pilot_project_records` without deleted projects (nor those of a deleted company) (migration 0022) | writes pass through to the table | every server query; the operator commands and `infra/backup.sh` read the table | n/a | n/a | as above |
| `pilot_membership_records` | Project membership: authority, task role, generation, `removed_at`/`removed_by` (ID, AUD) | `company/members.ts`, `pilot/routes.ts` (through the view) | `company/rooms.ts`; everything else reads the view | Indefinite; removal is a soft mark (0016) so history keeps its references | Keep while referenced | Push: own task role |
| `pilot_memberships` (view) | Current members of `pilot_membership_records`, without deleted projects, companies and people | writes pass through to the table | 16 modules (auth, delivery, approver, rooms...) | n/a | n/a | as above |
| `pilot_sessions` | Browser session `token_sha256`, expiry, revocation (ID, CRV) | `pilot/routes.ts:290` login, `pilot/auth.ts:219` touch, `company/operator.ts` revoke | `pilot/auth.ts` | Expires after 12 h (P-SES, `routes.ts:288`); expired rows go only by the operator expiry (§7b) | P-SES + purge | No |
| `pilot_device_records` | Device name, `credential_sha256`, last seen (written at most once a minute), revocation (ID, CRV) | `pilot/routes.ts:960` claim, `pilot/auth.ts`, `company/operator.ts` | `pilot/auth.ts`, `company/review.ts`, `pilot/project-routes.ts` | Indefinite; revoked rows kept | None proposed | Pull: own device id and name (`GET /device/me`). Verifier **No** |
| `pilot_devices` (view) | The rows of `pilot_device_records` without deleted devices (of a deleted project, company or person) (migration 0022) | writes pass through to the table | every server query; the operator commands and `infra/backup.sh` read the table | n/a | n/a | as above |
| `pilot_device_pairings` | Human user code, `poll_secret_sha256`, approver (ID, CRV) | `pilot/routes.ts:837`, `company/operator.ts` | `pilot/routes.ts` | Expires 600 s after creation (`routes.ts:807`, derived from `expires_at`); rows go only by the operator expiry (§7b) | Purge after expiry | No |
| `pilot_knowledge_revisions` | Imported knowledge graph JSONB, publisher (CTX, AUD) | `pilot/project-routes.ts` (`POST .../knowledge`) | `pilot/project-routes.ts`, `pilot/context.ts` | Indefinite, append-only by convention | P-FND: retained | Push, only while no specification is approved |
| `pilot_notes` | Note title and body, audience, author authority, who retired it and when (CTX, MSG) | `pilot/project-routes.ts`, `pilot/proposal-routes.ts`, `company/sharing.ts` | `pilot/context.ts` via `loadContextSources` (`project-routes.ts:265`), `company/sharing.ts`, `company/teams.ts` | Indefinite; no delete route (a PM retires a note: it leaves delivery and the lists, the row stays) | None proposed | Push (when `sharing.deliverToSessions` and not retired), whole, by reference, or counted as left out for space |
| `pilot_files` | Upload metadata: filename, sha256, `storage_name`, visibility, audience (CTX) | `pilot/project-routes.ts` (`POST .../files`, `.../share`) | `pilot/project-routes.ts`, `pilot/context.ts` | Indefinite; no delete route; bytes on disk (section 3.1) | None proposed | Push: shared files as a 1,200-character excerpt. Pull: whole file via `cocurrent_pilot_file` for the uploader's own private files and shared files in audience |
| `pilot_context_deliveries` | Issued bundle hash, task role, revision, generation per device (EVT) | `pilot/project-routes.ts` | `pilot/project-routes.ts` | Indefinite (one row per distinct bundle per device) | P-FND 7 d | No |
| `pilot_session_activity` | Device, opaque session key, client name, lifecycle timestamps, prepared bundle (EVT) | `pilot/project-routes.ts` (`POST /sessions/events`) | `pilot/project-routes.ts` (dashboard presence) | Indefinite | P-FND 7 d | No |
| `pilot_activity` | Project audit log: action, actor, `actor_label` (username, display name or device name), subject, scalar `detail`. `detail` includes project, device, room and thread names, the **filename** of a file the whole project can see when the row is written (a project-wide share and later downloads; never an upload or a role share) and the free-text **reason** (up to 500 characters) of a participant release (`company/rooms.ts`), and one `data.exported` row per project a company or project export read, with scope and id only (section 7a). Rows written before this rule still carry private and role-shared filenames (AUD, MSG) | `recordActivity` (`pilot/routes.ts:783`), called from 10 modules | `pilot/project-routes.ts`, `company/overview.ts`, `company/knowledge.ts` | Indefinite | P-EVID 90 d compact audit | No |
| `pilot_rate_limits` | Fixed-window counters (ID, OPS). The bucket key holds personal data: `login:<username as typed>:<client address>`, `pairing-create:<client address>`, and keys with a user, browser session or device id | `pilot/auth.ts` | `pilot/auth.ts` | A `login:` row is deleted by the next successful sign-in with that name from that address, a password-check row by the next correct password (`auth.ts:153`); otherwise, and always for pairing and session-event buckets, kept until the operator expiry (§7b) | Purge after window | No |
| `pilot_proposals` | Knowledge change request: text, rationale, questions, review mirror (CTX, MSG) | `pilot/proposal-routes.ts` | `pilot/proposal-routes.ts` | Indefinite | None proposed | Device-readable (`GET .../proposals`, own proposals unless PM) but no MCP tool wraps it |
| `pilot_proposal_reviews` | Every review decision and reason (AUD, MSG) | `pilot/proposal-routes.ts` | `pilot/proposal-routes.ts` | Indefinite, append-only | P-FND: audit retained | As above (review mirror on the proposal) |

### 2.3 Rooms, specifications and verification (0008-0014)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `collab_rooms` | Title, state, pins (epoch, base commit, profile), revision, event floor (CTX, OPS) | `collab/*`, `company/rooms.ts` | 15 modules | Indefinite; close is a state | Keep | Push |
| `collab_events` | Room event log: type, audience, 240-char summary, payload (EVT) | `collab/events.ts` | `collab/events.ts`, `collab/delivery.ts` | **Indefinite in practice.** `pruneEvents` (`collab/events.ts:195`) deletes below a floor, but nothing outside tests calls it | P-FND 7 d | Push: relevant summaries, at most 20 per page |
| `collab_request_ledger` | Replay identity and the **stored response JSONB** per device request (EVT) | `collab/ledger.ts` | `collab/ledger.ts` | 7-day TTL (`ledger.ts:8`) applied lazily: an expired row is ignored and deleted only when the same key is reused; otherwise it stays until the operator expiry (§7b) | 7 d + purge | Pull: a replay returns the earlier response to the same device |
| `collab_project_leads` | Current designated approver per project (ID) | `company/approver.ts` | 8 modules | Row replaced or deleted (`approver.ts:49`, `:137`); history in `collab_lead_appointments` | Keep | No (decides what the lead may read) |
| `collab_spec_proposals` | Proposed graph JSONB, source manifest, digest, rejection reason (CTX, AUD) | `collab/spec.ts` | `collab/spec.ts`, `company/review.ts`, `company/overview.ts`, `company/threads.ts` | Indefinite; a trigger forbids delete (0009) | P-FND: retained | Pull (`cocurrent_spec_review`) |
| `collab_spec_revisions` | Approved graph JSONB, approver, approval surface/session (CTX, AUD) | `collab/spec.ts` | `collab/spec.ts`, `company/*` | Indefinite; trigger forbids update and delete | P-FND: retained | Push (active revision), pull (`cocurrent_collections`, `cocurrent_record`) |
| `collab_check_profiles` | Check commands, limits, approval (VER) | `collab/spec.ts` | `collab/spec.ts`, `collab/verification.ts`, `company/checks.ts`, `company/rooms.ts` | Indefinite; trigger forbids delete | Keep | No |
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
| `collab_changes` | Per admitted snapshot: which paths are that participant's own change and the SHA-256 of the version each started from (SRC paths). The versions themselves are files in the room store | `collab/conflicts.ts` | `collab/conflicts.ts`, `expire-cli.ts` | Only the newest two per participant; expired after finish or leave; a person purge removes theirs and the versions only they needed, each as expiry removes a file (one named or saved again stays) | P-SRC | No |
| `collab_versions` | Per person and file: hashes of the last 50 versions saved as their own change (SRC paths); the bytes are files in the room store | `collab/conflicts.ts` | `collab/conflicts.ts`, `expire-cli.ts` | Expiry period (`expire-cli --days`, 30 by default) counted from when a version was first listed: all of someone who finished, left, was removed or was disabled; of someone active, all but the version their newest snapshot holds, one somebody else also had of a file that snapshot still changes, and files of an open finding. Removed with a person, with the files only they named | P-SRC | No |
| `collab_pairs` | Newest pair of snapshots compared, why a comparison failed, paths left out (SRC paths) | `collab/conflicts.ts` | `collab/conflicts.ts` | Indefinite | P-SRC | No |
| `collab_findings` | What clashes between two participants: file paths, an exported name, when said and cleared (SRC) | `collab/conflicts.ts` | `collab/conflicts.ts` | Cleared findings removed by expiry | P-SRC | Push: a notice to the two participants |

### 2.4 Company dashboard (0015)

| Table | Data (class) | Writers | Readers | Current retention | Proposed | Model-visible |
|---|---|---|---|---|---|---|
| `pilot_company_member_records` | Company role, added by (ID) | `company/members.ts`, `company/operator.ts`, `pilot/routes.ts` | `company/*`, `pilot/routes.ts` | **Hard-deleted** when a person is removed from the company (`members.ts:243`) | n/a | No |
| `pilot_company_members` (view) | The rows of `pilot_company_member_records` without deleted company memberships (of a deleted company or person) (migration 0022) | writes pass through to the table | every server query; the operator commands and `infra/backup.sh` read the table | n/a | n/a | as above |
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
| `pilot_operator_actions` | Operator support act or person export, actor, target (AUD) | `company/operator.ts`, `pilot/routes.ts`, `export-cli.ts` | `company/operator.ts`: that company's admins only, not the operator. An act on a person in no company, and a person export (`export-cli.ts`, section 7a), is stored with no company and no route returns it; `infra/backup.sh` reads `password.reset` rows, with or without one | Indefinite, append-only (section 2b) | P-EVID 90 d audit | No |
| `pilot_company_history` | Who added or removed a person, changed a company role, or created, renamed, moved or removed a team, its members and managers; team names (AUD) | `company/members.ts`, `company/teams.ts`, `pilot/routes.ts` (through `company/history.ts`) | `company/operator.ts` (`GET /companies/:id/operator-actions`): that company's admins only | Indefinite, append-only (section 2b) | P-EVID 90 d audit | No |

## 2a. Columns, readers and deletion

Every column of every table the migrations leave; sensitive ones (content, personal data, verifiers) in **bold**. A column a migration adds fails the test until it is named here. The harness ledger `cocurrent_migrations` is left out.

**Who can read** means through the server's routes, in the browser or with a device acting for that person; "project member" is a PM, engineer or viewer of that project. Whoever can reach the database, the volumes or a backup reads all of it.
**Deleted by** is what exists today. **Shown by**: `source` means only reading the code shows it; `test` names the test in `apps/server/test` that proves the deletion or mark named.

| Table | Columns | Who can read | Deleted by | Shown by |
|---|---|---|---|---|
| `cocurrent_deletions` | `id`, `kind`, `subject_id`, `marked_at`, `undone_at`, `purged_at`, `disabled_by_mark`, `files`, `replay` | No route | Nothing | source |
| `projects` | `id`, `name`, `lead_member_id`, `active_spec_revision`, `configuration_revision`, `epoch_id`, `created_at`, `updated_at` | Server only | Nothing | source |
| `attempts` | `attempt_id`, `project_id`, `candidate_digest`, `ordinal`, `request_id`, `request_digest`, `created_at` | Project members, as attempt status | Nothing | source |
| `project_attempt_cursor` | `project_id`, `last_ordinal`, `current_attempt_id`, `updated_at` | Server only | Nothing | source |
| `runner_jobs` | `attempt_id`, `project_id`, `candidate_digest`, `ordinal`, **`job`**, `job_digest`, `created_at` | Server only | Nothing | source |
| `pending_dispatches` | `attempt_id`, `project_id`, `ordinal`, `created_at` | Server only | Nothing | source |
| `session_snapshots` | `project_id`, `session_id`, `sequence`, `manifest_hash`, `epoch_id`, `base_commit`, `spec_revision`, `intent_revision`, **`manifest`**, **`blobs_dir`**, `admitted_at`, `capture_digest` | Manifest: the owner's device; a handoff's target, for the offered paths; the runner | Operator expiry (§7b), old unreferenced rows | test: `expiry.integration.ts` |
| `attempt_results` | `attempt_id`, `project_id`, `candidate_digest`, `ordinal`, `status`, **`result`**, **`projection`**, `recorded_at` | Status and check results: project members. Output, reason and clashing files: PMs and engineers. Old `logs`: no pilot route | Operator expiry (§7b): raw output only, never the row | test: `expiry.integration.ts` |
| `pilot_users` | `id`, **`username`**, **`username_key`**, **`display_name`**, **`password_hash`**, `is_product_admin`, `created_at`, `disabled_at` | Names: people in the same company or project; the operator lists all. Hash: no route | Nothing; disable is a mark | source |
| `pilot_organization_records` | `id`, **`name`**, **`name_key`**, `created_by`, `created_at` | Its company members; the operator | Nothing | source |
| `pilot_project_records` | `id`, `organization_id`, **`name`**, **`name_key`**, `context_revision`, `created_by`, `created_at` | Project members; company admins | Nothing | source |
| `pilot_membership_records` | `id`, `project_id`, **`user_id`**, **`authority`**, **`task_role`**, `created_at`, `generation`, `removed_at`, **`removed_by`** | Project members; company admins | Nothing; removal is a mark | test: `company-members.integration.ts` |
| `pilot_sessions` | `id`, `user_id`, **`token_sha256`**, `created_at`, `expires_at`, `last_seen_at`, `revoked_at` | No route | Operator expiry (§7b) once expired; logout, disable and reset mark it revoked | test: `expiry.integration.ts` |
| `pilot_device_records` | `id`, `project_id`, `user_id`, **`name`**, **`credential_sha256`**, `created_at`, **`last_seen_at`**, `revoked_at` | The owner, a PM of its project, the operator. Hash: no route | Nothing; revocation is a mark | source |
| `pilot_device_pairings` | `id`, `project_id`, **`device_name`**, **`user_code`**, **`poll_secret_sha256`**, `state`, `approved_by`, `approved_at`, `device_id`, `claimed_at`, `expires_at`, `created_at` | A signed-in member who types the code; the connector holding the poll secret | Operator expiry (§7b), expired or used | test: `expiry.integration.ts` |
| `pilot_knowledge_revisions` | `id`, `project_id`, `revision`, **`title`**, **`document`**, `node_count`, `edge_count`, `published_by`, `published_authority`, `published_at` | Project members, filtered by task role; PMs whole | Nothing | source |
| `pilot_notes` | `id`, `project_id`, **`title`**, **`body`**, `audience_kind`, `audience_role_keys`, `author_id`, `author_authority`, `created_at`, `audience_team_id`, `retired_at`, `retired_by` | Project members in its audience; a PM in the browser, every PM and admin note | Nothing; retiring is a mark | source |
| `pilot_files` | `id`, `project_id`, **`filename`**, `media_type`, `byte_size`, `sha256`, **`storage_name`**, `visibility`, `audience_kind`, `audience_role_keys`, `uploader_id`, `uploaded_at`, `shared_by`, `shared_by_authority`, `shared_at` | The uploader; if shared, its audience | Nothing | source |
| `pilot_context_deliveries` | `device_id`, `bundle_hash`, `member_id`, `task_role`, `context_revision`, `issued_at`, `member_generation` | Server only | Nothing | source |
| `pilot_session_activity` | `device_id`, `session_key`, `project_id`, **`user_id`**, `member_id`, **`client`**, `started_at`, `last_event`, `last_event_received_at`, `last_observed_at`, `ended_at`, `prepared_bundle_hash`, `prepared_task_role`, `prepared_context_revision`, `prepared_at`, `prepared_member_generation` | The person; a PM, everyone's | Nothing | source |
| `pilot_activity` | `id`, `project_id`, `action`, `actor_kind`, `actor_id`, **`actor_label`**, `subject_ref`, **`detail`**, `created_at` | Every project member in the browser, viewers included | Nothing | source |
| `pilot_rate_limits` | **`bucket_key`**, `attempt_count`, `window_started_at`, `locked_until` | No route | A successful sign-in or password check, its own bucket only (section 2.2); Operator expiry (§7b) | test: `expiry.integration.ts` |
| `pilot_proposals` | `id`, `project_id`, `state`, **`title`**, **`requested_change`**, **`rationale`**, **`affected_source_refs`**, **`expected_impact`**, **`unresolved_questions`**, `author_id`, `author_member_id`, `author_task_role`, `submitted_via`, `created_at`, `base_context_revision`, `base_knowledge_revision`, `reviewer_id`, `reviewed_at`, `reviewed_against_context_revision`, `reviewed_against_knowledge_revision`, **`review_reason`**, `published_at`, `published_note_id`, `published_context_revision` | The author; a PM, all | Nothing | source |
| `pilot_proposal_reviews` | `id`, `proposal_id`, `reviewer_id`, `reviewer_authority`, `decision`, **`reason`**, `reviewed_against_context_revision`, `reviewed_against_knowledge_revision`, `created_at` | As the proposal | Nothing | source |
| `collab_rooms` | `id`, `project_id`, `pilot_project_id`, **`title`**, `state`, `revision`, `last_event_seq`, `retained_from_seq`, `created_at`, `spec_revision`, `epoch_id`, `base_commit`, `profile_id` | Any project member | Nothing; closing is a state | source |
| `collab_events` | `room_id`, `seq`, `type`, `audience`, `audience_participant_ids`, `subject_ref`, `revision`, **`summary`**, **`payload`**, `created_at` | Room participants, by audience | No running code; `pruneEvents` has no caller | source; the function: `collab-delivery.integration.ts` |
| `collab_request_ledger` | `actor_device_id`, `operation`, `request_id`, `room_id`, `body_hash`, **`response`**, `created_at`, `expires_at` | The device that sent the request | An expired row, when its key is reused; Operator expiry (§7b) | test: `collab-primitives.integration.ts`, `expiry.integration.ts` |
| `collab_project_leads` | `pilot_project_id`, **`lead_user_id`**, `recorded_at` | Project members; company admins | Clearing or replacing the approver; a restore re-applying a removal | test: `company-approver.integration.ts` |
| `collab_spec_proposals` | `id`, `pilot_project_id`, `base_revision`, **`graph`**, `graph_hash`, **`source_manifest`**, `source_manifest_hash`, `proposal_digest`, `submitted_by_user`, `submitted_via`, `submitted_device_id`, `state`, `created_at`, `rejected_by`, `rejected_at`, **`rejection_reason`** | Any project member | Nothing (a trigger refuses deletion) | source |
| `collab_spec_revisions` | `pilot_project_id`, `revision`, `proposal_id`, **`graph`**, `graph_hash`, **`source_manifest`**, `source_manifest_hash`, `proposal_digest`, `approved_by_user`, `approved_at`, `approval_surface`, `approval_session_id` | Any project member | Nothing (a trigger refuses deletion) | source |
| `collab_check_profiles` | `id`, `pilot_project_id`, **`profile`**, `profile_digest`, `submitted_by_user`, `state`, `approved_by_user`, `approved_at`, `created_at` | Server only; project members see check names | Nothing (a trigger refuses deletion) | source |
| `collab_participants` | `id`, `room_id`, **`device_id`**, **`member_id`**, `generation`, `state`, `joined_at`, `ended_at`, **`last_heartbeat_at`**, `capture_blocked`, `capture_blocked_sequence`, `capture_head`, `capture_order` | Any project member | Nothing; leaving is a state | source |
| `collab_intent_requests` | `id`, `ordinal`, `participant_id`, `request_id`, `kind`, **`requested`**, **`outcome`**, **`conflicts`**, `based_on_revision`, `resulting_revision`, `created_at` | The participant; project members see the latest outcome | Nothing | source |
| `collab_intents` | `participant_id`, `revision`, `lease_id`, `spec_revision`, `task_ids`, `requirement_ids`, `contract_ids`, `consumes_contract_ids`, **`planned_paths`**, **`interfaces`**, **`summary`**, `admitted_by_request`, `updated_at` | Any project member | Nothing | source |
| `collab_claims` | `id`, `room_id`, `owner_participant_id`, `kind`, `mode`, **`value`**, **`shape`**, `state`, `revision`, `granted_by_request`, `granted_at`, `released_at`, **`release_reason`** | Any project member | Nothing; release is a state | source |
| `collab_contributions` | `participant_id`, `room_id`, `state`, `project_id`, `session_id`, `final_sequence`, `final_manifest_hash`, `final_attempt_id`, `recorded_at`, **`transfers`**, **`withdrawals`**, `revision`, `retained_by` | Any project member | Nothing | source |
| `collab_candidate_selections` | `attempt_id`, `room_id`, `selection_digest`, `required`, `included`, `excluded`, `created_at`, `transfers` | Any project member | Nothing | source |
| `collab_transport_receipts` | `participant_id`, `through_seq`, `recorded_at` | Server only | Nothing | source |
| `collab_session_outputs` | `device_id`, `session_key`, `participant_id`, `gen`, `member_generation`, `context_revision`, `spec_revision`, `room_revision`, `bundle_hash`, `fence`, `cursor`, `kind`, `recorded_at` | Server only | Nothing | source |
| `collab_session_resets` | `id`, `device_id`, `session_key`, `gen`, **`reason`**, `member_generation`, `context_revision`, `spec_revision`, `room_revision`, `bundle_hash`, `fence`, `recorded_at` | Server only | Nothing | source |
| `collab_acks` | `id`, `device_id`, `participant_id`, `session_key`, `through_seq`, `bundle_hash`, `message_ids`, `recorded_at` | Server only | Nothing | source |
| `collab_messages` | `id`, `room_id`, `seq`, `from_participant_id`, `to_kind`, `to_participant_id`, `to_task_role`, `audience_participant_ids`, `kind`, **`body`**, **`refs`**, `in_reply_to`, `state`, `revision`, `resolved_by`, `resolved_at`, `created_at` | Sender and addressees (a room message: every participant); the approver | Nothing | source |
| `collab_plan_steps` | `id`, `room_id`, `owner_participant_id`, **`title`**, `task_ids`, `claim_ids`, `state`, `ordinal`, `revision`, `created_at`, `updated_at` | Any project member | Nothing | source |
| `collab_handoffs` | `id`, `room_id`, `from_participant_id`, `to_kind`, `to_participant_id`, `to_task_role`, `target_participant_ids`, `claim_ids`, **`scope_paths`**, `plan_step_ids`, `next_task_ids`, **`summary`**, `checkpoint_sequence`, `checkpoint_manifest_hash`, `checkpoint_scope_digest`, `checkpoint_base_commit`, `checkpoint_epoch_id`, `git_commit`, `state`, `revision`, `decided_by`, `decided_at`, `receiver_sequence`, `receiver_manifest_hash`, `created_at` | Any project member | Nothing | source |
| `collab_contribution_views` | `view_hash`, `project_id`, `session_id`, `sequence`, `raw_manifest_hash`, **`removed_scopes`**, `created_at` | Server only | Nothing | source |
| `collab_changes` | `room_id`, `participant_id`, `sequence`, **`files`**, `updated_at` | Server only | Expiry, after finish or leave | source |
| `collab_versions` | `room_id`, `participant_id`, **`path`**, `saved`, `file`, `sequence`, `seen_at` | Server only | Expiry, after finish or leave | source |
| `collab_pairs` | `room_id`, `participant_a`, `participant_b`, `a_sequence`, `b_sequence`, `checked_at`, `failure`, `failing_since`, `told_at`, **`left_out`** | Server only | Nothing | source |
| `collab_findings` | `room_id`, `participant_a`, `participant_b`, `key`, `kind`, `cause`, **`cause_file`**, **`effect_file`**, **`symbol`**, **`renamed_to`**, `gone`, `a_sequence`, `b_sequence`, **`sides`**, `unjudged`, `first_seen`, `announced_at`, `cleared_since`, `resolved_at` | The two participants, as notices | Expiry, once cleared | source |
| `pilot_company_member_records` | `organization_id`, **`user_id`**, **`role`**, `added_by`, `created_at` | Company members | Removing the person; a restore re-applying a removal | source |
| `pilot_teams` | `id`, `organization_id`, `parent_id`, **`name`**, `position`, `created_at` | Company members | Removing the team | test: `company-teams.integration.ts` |
| `pilot_team_members` | `team_id`, `organization_id`, **`user_id`**, `position` | Company members | Removing the team or the person; a restore re-applying a removal | source |
| `pilot_team_managers` | `team_id`, `organization_id`, **`user_id`** | Company members | Removing the team or the person; a restore re-applying a removal | source |
| `pilot_project_access_requests` | `id`, `project_id`, **`user_id`**, `requested_role`, **`message`**, `state`, `decided_by`, `decided_at`, `created_at` | Company admins and the project's PMs | Nothing | source |
| `pilot_settings` | `scope`, `scope_id`, `settings`, `revision`, `updated_by`, `updated_at` | Project: its members and company admins. Company and team: company members | Nothing; a change overwrites the row | source |
| `pilot_settings_history` | `id`, `scope`, `scope_id`, **`before`**, **`after`**, **`changed_by`**, `changed_at` | As the settings | Nothing | source |
| `collab_lead_appointments` | `id`, `pilot_project_id`, **`lead_user_id`**, **`previous_lead_user_id`**, **`appointed_by`**, `reason`, `appointed_at` | Project members; company admins | Nothing | source |
| `collab_spec_documents` | `pilot_project_id`, `sha256`, **`content`**, `byte_size`, `created_by`, `created_at` | Any project member | Nothing (a trigger refuses deletion) | source |
| `collab_spec_drafts` | `id`, `pilot_project_id`, `author_user_id`, `base_revision`, **`title`**, **`graph`**, `state`, `proposal_id`, `created_at`, `updated_at`, `version` | Any project member (the MCP tool: the author only) | Nothing; discard is a state | source |
| `pilot_threads` | `id`, `project_id`, **`title`**, `subject_ref`, `created_by`, `created_at`, `last_message_at` | Any project member | Nothing | source |
| `pilot_thread_messages` | `id`, `thread_id`, `author_id`, **`body`**, `created_at` | Any project member | Nothing | source |
| `pilot_thread_reads` | `thread_id`, `user_id`, **`last_read_at`** | The person | Nothing | source |
| `pilot_operator_actions` | `id`, `organization_id`, **`actor_user_id`**, **`target_user_id`**, `action`, `created_at`, `deletion_id`, `actor_label` | That company's admins, through the API; rows with no company (person exports included), no API reader (section 2.4) | Nothing | source |
| `pilot_company_history` | `id`, `organization_id`, **`actor_user_id`**, `action`, **`target_user_id`**, `team_id`, `team_name`, `old_team_name`, `old_role`, `new_role`, `created_at` | That company's admins, through the API | Nothing | test |

## 2b. Append-only audit records

Migration 0021 puts a trigger on `pilot_activity`, `pilot_operator_actions`, `pilot_settings_history`, `collab_lead_appointments`, `pilot_proposal_reviews` and `pilot_company_history`: UPDATE, DELETE and TRUNCATE fail. One way through, for the deletion workflow that does not exist yet: `SELECT cocurrent_allow_audit_purge()` allows UPDATE and DELETE (never TRUNCATE) until that transaction ends. No product code calls it; the tests and the load-fixture cleanup do. It protects against bugs, ordinary use of the application and stray scripts. It does **not** protect against anyone who can run SQL as the database owner, which the server's own database account is: they can call the function, or disable or drop the trigger. `test/audit.integration.ts` proves the rules.

## 3. Files on the server host

All under `COCURRENT_PILOT_DATA_DIR` (absolute path required, `pilot/config.ts`; `/var/lib/cocurrent/pilot` on the `uploads` named volume in `infra/compose.product.yaml`) or the operator runner configuration.

### 3.1 Uploaded files

`<dataDir>/files/<uuid>.bin`, mode 0600 in a 0700 directory (`pilot/files.ts:113-134`). Plain text, Markdown or JSON, at most 256 KiB each (`PILOT_FILE_LIMITS`). Written by `POST /projects/:id/files`; read by the download route, `cocurrent_pilot_file` and the context builder. **No delete path.** A file row and its bytes live forever. They count against the company's storage limit (docs/SECURITY.md "Storage limits").

### 3.2 Room blob store (CR-06)

`<dataDir>/collab/<room project id>/blobs/<sha256>` (`collab/transport.ts:56`). Written by `PUT /rooms/:roomId/blobs/:sha256` (`transport.ts:347-366`) through `storeBlob` (`transport.ts:108`): exclusive create, 0600, 1 MiB per body (`MAX_BLOB_BYTES`, `transport.ts:41`). Each blob is a saved source file (SRC). It is written **before** any manifest references it. The 20 MiB overlay cap (`MAX_OVERLAY_BYTES`) applies to one snapshot, not to the store. Read by snapshot admission, the runner (through `session_snapshots.blobs_dir`) and the handoff checkpoint route (`collab/handoff.ts:1174`).

Current retention: **collected only by the operator expiry** (§7b): a blob no kept manifest of the room names, once the file is older than the period. A re-upload of a stored blob refreshes its age. Nothing runs by itself. The store counts against the company's storage limit and the server's disk floor (docs/SECURITY.md "Storage limits"). Retention matches CR-06 (engineering-library `05-review/CODE-REVIEW.md`). One correction to CR-06's wording: "existing event pruning" refers to `pruneEvents`, a function only tests call; no running job prunes events either.

### 3.3 Runner private area (when a runner is configured)

`<privateRoot>/cocurrent-run-<attemptId>-<random id>/`, one per run, made and removed by the checks service (`collab/checks.ts` `run`), holds `private.git` (a private Git object store with the imported baseline and one commit per admitted snapshot, `apps/runner/src/demo-runner.ts`), `admit-<n>.index` files and `candidate-<attemptId>/`, the materialized candidate tree (up to 50,000 files and 1 GiB). Containers are removed after each run (`docker rm -f`). **The whole run directory is removed when the run ends, however it ends**; what a killed service left is removed when it starts again. `baselineRepository` and `trustedRoot` are operator inputs, read only.

The web server is told `COCURRENT_CHECKS_SOCKET` or `COCURRENT_COLLAB_VERIFICATION=off`. `infra/compose.product.yaml` and `infra/compose.staging.yaml` alone set it off, so nothing is run and this area does not exist; `infra/compose.checks.yaml` adds the service.

## 4. Files on a participant's machine

Root: `COCURRENT_PILOT_HOME`, default `~/.config/cocurrent/pilot` (`packages/adapters/src/pilot-client.ts:90`), directories 0700. The server cannot reach or delete any of it; the machine's user (and anyone with that account or its disk) reads it. "Never deleted" rows are shown by source only; logout removing the credential is tested (`packages/adapters/test/pilot-connector.test.ts`).

| Path | Data (class) | Writer | Current retention | Model-visible |
|---|---|---|---|---|
| `credentials/<deviceId>.cred` | **Device credential** in clear, 0600 (secret) | `pilot-cli.ts:232` at pairing claim | Deleted by `cocurrent-pilot logout` (`pilot-cli.ts:363`); the device stays valid server side until revoked | No: read only to build the `Authorization` header (`pilot-mcp-server.ts:127`, `pilot-cli.ts`) |
| `bindings.json` | Workspace path, origin, project, device id, credential file path (ID) | `pilot-cli.ts` | Entry removed by logout | No |
| `credentials/<deviceId>.cred.origin` | The server address the key was made for (ID) | `pilot-client.ts` `writeCredential` | With its credential | No |
| `client-setup.json`, `client-backups/*` | Which client settings files were added to, and a copy of each as it was, 0600. A copy holds whatever those settings held, secrets included | `client-setup.ts` | Deleted by `cocurrent uninstall` | No |
| `workspace-installs.json` | Settings file paths and the hook commands `install` wrote | `pilot-cli.ts` | Never deleted | No |
| Entries in `~/.claude/settings.json`, `~/.claude.json`, `~/.codex/hooks.json`, `~/.codex/config.toml` | Commands and paths, no credential | `client-setup.ts` | Removed by `cocurrent uninstall` | Tool names and descriptions |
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
| Product and staging compose stacks (`infra/compose.product.yaml`, `compose.staging.yaml`) | Docker json-file driver on the host | Each container's stdout/stderr; whoever can run Docker on the host reads it | 3 files of 10 MB per container. **This caps size, not age**: a quiet stack keeps lines indefinitely. Removing or recreating the container removes its log |
| Caddy, staging only (`infra/staging.Caddyfile`) | stdout, so the same driver and limits | Access and error logs: **client address**, host, method, URI and request headers, with `Authorization`, `Cookie`, `Set-Cookie` and the pairing poll secret redacted or deleted (absence of the secrets: `infra/staging-rehearsal.sh`) | same |
| PostgreSQL (both stacks) | stderr, so the same driver and limits | With default logging, a failed statement and its `DETAIL`, which can quote a **key value** such as a username | same |
| Companion (`apps/companion/src/companion.mjs`) | stderr, one JSON line per event | Ids, sequences, reasons; no bodies or credentials (`apps/companion/src/AGENTS.md`) | Terminal or the launcher's capture |
| Hooks (`pilot-cli.ts`) | stderr | `cocurrent: update deferred (<code>)` style lines | Native client's own transcript |
| Runner output | `attempt_results.result.output` (section 2.1) | At most 32 KB of a failed check's stdout/stderr, cleaned; credentials of the known signatures removed | Until the operator expiry |
| Checks service (`checks-serve-cli.ts`) | stdout (JSON lines) | A run that could not be set up: the runner's words, which can name server folders, cleaned and at most 2,000 characters; a container it could not remove: its id. Never what the project's code printed | Whatever the process supervisor keeps |

## 6. Model-visible context and secrets

**What a session receives automatically (push).** `GET /pilot/v1/context/current` builds a bundle from `loadContextSources` (`pilot/project-routes.ts:265`) through the pure builder in `pilot/context.ts`: the active approved revision (`company/delivery.ts`) or, before any approval, the latest knowledge revision; notes; and 1,200-character excerpts of **shared** files. Private uploads are never passed to the builder. `GET /pilot/v1/collab/context` (`collab/delivery.ts`) adds room state: participants, intents, active claims, plan steps, open handoff offers, retained contributions, candidate status and exclusions, bounded previews of open messages addressed to the reader, and up to 20 event summaries. Budget: 10,000 characters (`DELIVERY_TEXT_BUDGET`). Runner logs are replaced by a `runner://` pointer (`collab/verification.ts:821`). Thread text and access-request messages are never pushed.

**What an agent can fetch (pull).** Any route a device credential may call through the MCP tools: shared files and the uploader's own private files whole, reference documents, drafts it authored, proposals, threads, messages, rooms. All are scoped by `resolveAccess` + `can` to the device owner's role in one project.

**Secrets stay out, source-level check.** The server stores only verifiers: `pilot_users.password_hash` (scrypt), `pilot_sessions.token_sha256`, `pilot_device_records.credential_sha256`, `pilot_device_pairings.poll_secret_sha256`. Today these columns are named in five server files: `pilot/auth.ts`, `pilot/routes.ts`, `company/operator.ts`, `pilot-bootstrap-cli.ts`, and `delete-cli.ts`, which only overwrites a password hash. None is named in the delivery builders (`pilot/context.ts`, `collab/delivery.ts`, `company/delivery.ts`), and the server source has no `SELECT *` on an identity table. On the participant machine, `readCredential` over `readSecretFile` (the only readers of the stored device credential) is called only from `pilot-cli.ts` and `pilot-mcp-server.ts`, to build the request header. `apps/server/test/data-inventory.test.ts` pins all of this: a new file naming a verifier column, a builder naming one, or a new credential reader fails the test and needs a review.

**What this check does not cover.** Text people or agents write (notes, files, messages, threads, reference documents, spec graphs, handoff summaries) is delivered or returned **verbatim**. Since CC-021 a write holding one of the listed provider credential shapes is refused (`pilot/credential-gate.ts`); any other secret pasted into a note reaches sessions, as does text stored before that check. Source admission refuses `.git`, `.env*` and similar paths (`collab/transport.ts:186`, `test/transport-exclusion.test.ts`), and the credential locations in `specs/sensitive-paths.json` (CC-004). Saved file **contents** are scanned for the listed provider credential shapes only: the companion does not capture a matching file, and the blob upload (`collab/transport.ts:371`) and handoff checkpoint routes refuse the bytes (the two scanners' rules are pinned together by `test/credential-content.test.ts`). It is not a general secret detector; `docs/SECURITY.md` lists what passes, including blobs stored before the rule.

## 7. Backups

`infra/backup.sh` (CC-015, [BACKUP.md](BACKUP.md)) captures the database and the whole upload volume in one pause of the pilot and restores them together, at the same absolute layout. `infra/server-readiness.md` §4 and §6a measured why: `session_snapshots.blobs_dir` stores an absolute path, so a database-only dump is insufficient. Nothing schedules a backup, ships it off the host or expires it. Proposed retention is P-BKP (CC-RETENTION-001), which also requires restores to re-apply current deletion records before access: a restore re-applies the revocation and removal marks of the current database (BACKUP.md lists which) and holds closed without them. No deletion ledger exists, so deletions (no workflow exists) and decisions taken between the last backup and a total loss leave nothing a restore could re-apply.

What backup and restore write, all on the operator's host or wherever the operator copies it. No route serves any of it, and nothing expires it (source only unless a test is named):

| Store | Holds | Who reads | Deleted by |
|---|---|---|---|
| Backup set `<project>-<stamp>/` and its off-host copy | The whole database and upload volume | The set's owner (0700/0600); the off-host copy needs its own key | The operator, by hand |
| Revocation exports `<project>-<sequence>.tsv` and `.hmac` | User, device, session, membership, company, team and project ids with timestamps | The owner of the records directory | The operator, by hand |
| `restore.log`, beside the exports | Stale-export overrides (operator account name, uid, reason) and **usernames** whose password reset a restore undid | same | Nothing; appended to |
| `cocurrent_restore_overrides` table, made by `backup.sh` on a restore (not by a migration) | The same override and undone-reset lines, `recorded_at` | Database access only; no route | Nothing; a later backup carries it |
| `${TMPDIR:-/tmp}/cocurrent-restore.*` | A private copy of the set and records during a restore | The restoring user | Removed when restore exits (`infra/backup-rehearsal.sh`); SIGKILL leaves it |

Staging also keeps Caddy's certificates and ACME account in the `caddydata` volume; it is outside the backup.

## 7a. Operator export

`apps/server/src/export-cli.ts` ([OPERATIONS.md](OPERATIONS.md) "Operator export") copies one project's, company's or person's data into a new directory (0700, files 0600) wherever the operator points it: rows as `tables/<table>.jsonl`, uploaded files, retained source blobs and `manifest.json`. **It holds customer source and personal data in the clear.** No route serves it and nothing expires it; the operator removes it (source only for that). `apps/server/src/data-map.ts` says which rows belong to each scope; `test/export.integration.ts` proves the rules below.

- One read-only repeatable-read transaction, so the rows agree with each other. The only write is the record of the export. A company or project export adds an audit row in each project read (scope and its id, the operating-system user, no counts), which every member of that project can read. A **person export** is never written there, because that log would tell colleagues about it: it adds one `person.exported` operator action (the person, the operating-system user, the time) with no company, which no route returns. An export of a company with no project leaves no record; the command says so and the manifest records it with `auditRecords: 0`. A run that fails or is killed records nothing and leaves no manifest.
- Columns whose name could be a verifier's are never read into the output (password, session, device and pairing verifiers and the pairing code among them); `manifest.json` lists them per table.
- A company or project export holds back what a PM of the project cannot read in the product. `manifest.json` counts the rows per table under `heldBack`:

| Held back | What the row keeps |
|---|---|
| Uploads that are private, or shared with some task roles only (name, bytes, hash, type) | id, project, size, uploader, visibility |
| Messages to one participant or one task role (text, references, kind, state) | id, room, sequence, sender, recipients, time |
| The stored answer to sending or resolving such a message, its request hash and id, and the device that asked | room, operation, time |
| The room events of such a message (that it was posted or resolved, and its kind) | room, sequence, time |
| An engineer's note shared with their team (title, text) | id, project, author, team, time |
| Session reset reasons | everything else |
| Runner output (`attempt_results.result.output`, and `logs` of older rows) | status, checks, setup reason, why it did not pass |
| The check profile: commands, limits, runner image and fixture digests | the check ids |
| Filenames of the uploads above in older activity rows | the rest of the row |

- A company or project export **does hold** saved source (manifests and blobs), which in the product only its owner's device reads: the export exists to hand it over. It also holds messages to a whole room, superseded and rejected intent requests, retired notes and discarded drafts (each was readable when written), company operator actions (read by company admins) and each person's thread read times.
- Company and team changes (`pilot_company_history`): a company export has its company's, a person export the ones that person made (not the ones made about them), a project export none.
- A person export holds their account, what they wrote and their uploads (private ones whole) in projects where they are **currently** a member. From a project they were removed from, only their membership record, access requests, company and team rows, and other rows that carry no project content remain. It leaves out room events, stored request responses and combined verification results, which carry other people's content.
- A runner image digest stays in `runner_jobs`, which records what each attempt was dispatched with: the digests of the profile and image, no command.
- Where a row names someone who is not an exported member (removed from the company, the operator), a company or project export adds that person's id and display name to `pilot_users`, never the username: someone outside the member list may be the operator. A person export names nobody else.
- Not exported: the migration ledger; the `cocurrent_restore_overrides` table a restore makes (section 7, listed in `notExported`); verifier columns; `session_snapshots.blobs_dir`, a path on the server; container logs; participants' machines; runner directories. Browser sessions, sign-in rate-limit buckets and personal settings are in a person export only. A table that `data-map.ts` does not list fails the run by name.
- A stored file that is missing, does not hash to its record, is not a regular file (a link, a directory) or resolves outside the data directory is left out and listed under `problems`; `complete` is then false and the exit status 1. A data directory that does not exist is refused before anything is written.
- Before anything is written, each room in scope must have its blob store at `<data dir>/collab/<room>/blobs` (the data directory itself may be reached through a link, nothing below it), and every exported snapshot's recorded `blobs_dir` must be that directory; otherwise the run fails. `infra/backup.sh restore` puts the volume back at the same path and leaves `blobs_dir` as dumped, so a restored stack passes. A room with retained uploads and no snapshot records no path, so a wrong data directory is not detected from it alone.

## 7b. Operator expiry

`apps/server/src/expire-cli.ts` ([OPERATIONS.md](OPERATIONS.md) "Operator expiry"). Without `--apply` it changes nothing and prints counts per project. The period is 30 days (`--days N`, at least 1). `test/expiry.integration.ts` proves the rules below.

| Data | Removed | Always kept |
|---|---|---|
| `session_snapshots` rows of rooms | Older than the period | Each session's latest; what a contribution retains; what a contribution view or an accepted handoff's stale-owner check reads; the checkpoint of an open (offered) handoff; what the current attempt, or an attempt with no result yet and younger than the period, uses |
| Room blobs (§3.2), and temporary files left there | No kept manifest of the room names it and the file is older than the period. A re-upload of an existing blob counts as fresh | Everything a kept snapshot names |
| `attempt_results` of rooms | The runner output (`result.output`, removed; `result.logs` of older rows, replaced by `[runner output expired]`; `result.outputExpired` marks both), and the stderr in a "container could not be created" reason, in `result` and `projection` | The current attempt's; status, checks, digests, dates |
| `collab_request_ledger`, `pilot_device_pairings`, `pilot_sessions`, `pilot_rate_limits` | A day after they stop having any effect: entry expired; pairing expired or used; session past `expires_at` (a revoked one too, only once it has expired, so restoring an older backup cannot bring it back); window and lock over | Everything still in effect |

Room events, uploads, notes, messages, attempts, jobs and selections are never removed. Snapshots and results of verification scopes that are not rooms (the demo runtime) are not touched. Each batch that removes snapshots or output adds a `data.expired` row to the project's activity log, and a later export says so (`manifest.json` `expired`). Data restored from an older backup is back until the command is run again.

## 7c. Operator deletion

`node apps/server/dist/delete-cli.js (mark|undo|purge) (--project|--company|--person) <id> [--apply]` (or `replay`), with the server's `COCURRENT_DATABASE_URL` and `COCURRENT_PILOT_DATA_DIR`. A plan unless `--apply`; output is ids and counts. 30 days is fixed. No route, button or timer.

- **Mark.** From the commit on, the views of migration 0022 hide the project, company (with all its projects) or person, its devices stop, and the answers are those for something that never existed. A person's account is disabled. Sessions that only served it are signed out. Refused while a room is open, and for the only admin of a company or only PM of a project.
- **Undo**, within 30 days: everything is as it was, except sign-in sessions, and except what a person who has since left the company or been deleted held (ended and counted). A disabled account keeps its places.
- **Purge**, after 30 days. Project or company: every table `data-map.ts` assigns to it is emptied of it, then the uploads and room blob stores are removed. Kept, without content: the audit rows (`PURGE_KEEPS`: actor labels, details, settings before and after, team names, review reasons) and the project and company rows, renamed `Deleted project <id>`. Accounts of people stay. Person: username, display name, password, sign-in sessions and buckets, and device names go; memberships end; what they wrote and did stays under "Deleted person".
- **Not removed:** backups (until they age out), server logs, exports already made, a participant's own machine, a record's filename-free ids, and a person's name where other people typed it.
- **Restore.** A restore re-applies marks and undos from the revocation records and runs purges again before the server serves ([BACKUP.md](BACKUP.md)).

## 8. Gaps and owner decisions

| # | Gap (current code) | Store | Owner decision needed |
|---|---|---|---|
| G1 | Room blobs are collected only when an operator runs the expiry (CR-06; bounded by the company storage limit) | §3.2 | D1, D3 |
| G2 | Uploaded files and their rows are never deleted (bounded by the company storage limit). Drafts, threads, notes and other written text have no per-company limit; the disk floor stops them (docs/SECURITY.md "Storage limits") | §3.1, `pilot_files` | D1, D2 |
| G3 | Event pruning exists only as a function; no job calls it, so `collab_events` grows forever | `collab_events` | D1 (event days) |
| G4 | Expired rows (sessions, device pairings, request ledger, rate-limit buckets) are purged only when an operator runs the expiry | §2.2, §2.3 | D4 (purge cadence; low risk, no customer content) |
| G5 | A runner run directory left by a failed removal or a killed process is never collected | §3.3 | D3 |
| G6 | `runner_jobs`, selections and result statuses have no expiry; raw logs are unredacted until an operator expires them | §2.1, §2.3 | D1 (P-EVID 30/90 d?), D6 |
| G7 | Participant-side state (companion inbox, manifests, blob copies, session files) is never cleaned, and logout leaves it behind | §4 | D5 |
| G8 | No deletion workflow: no route deletes a user, project, company, note, file, message or thread. User removal is a disable flag; membership removal is a soft mark. Several tables forbid delete by trigger | all | D2 |
| G9 | Export is an operator command only (section 7a): no self-service request; a person export is recorded where only database access reads it | §7a | D2 |
| G10 | Container logs are limited by size only; nothing expires them by age | §5 | D4 |
| G11 | No scheduled or off-host backup and no deletion ledger for restores to re-apply (P-BKP prerequisite); `infra/backup.sh` re-applies only the current database's revocation marks | §7 | D7 |
| G12 | Human-written context is model-visible verbatim; only listed provider credential shapes are refused at write, and stored text is never rescanned | §6 | D6 |
| G13 | Audit tables (`pilot_activity`, `pilot_settings_history`, `pilot_operator_actions`, reviews, appointments, `pilot_company_history`) are append-only but have no access-review or retention rule | §2 | D2, D1 (90 d compact?) |

| # | Decision | Options seen in the sources |
|---|---|---|
| D1 | Retention days per class: events, source snapshots/blobs (unpinned), verification detail, compact audit | P-FND (events 7 d, blobs 24 h after unreferenced, candidates 7 d) vs P-SRC/P-EVID (source 7 d, detail 30 d, audit 90 d). They conflict on source history |
| D2 | Deletion and export workflow: who may ask (company admin, operator), what is deleted versus tombstoned, how immutable approved revisions and documents (trigger-protected) are handled, receipts | None specified; CC-RETENTION-001 §4-5 assume a logical-deletion timestamp and closure receipt exist |
| D3 | Blob GC rule: what counts as a reference (latest snapshot per session, retained contributions, open handoffs, current and evidenced candidates), dry-run first, operator authorization | CR-06 repair and `docs/DATA-MODEL.md`: reference-aware, transactional, dry-run, explicit operator authorization |
| D4 | Purge cadence for expired auth rows, and an age limit for container logs | Not proposed anywhere |
| D5 | Whether the CLI cleans participant-side state on logout or leave | Not proposed |
| D6 | Redaction of runner output, and rescanning human-written context already stored | `PRIVACY-AND-CUSTOMER-HOSTED-DEPLOYMENT.md` §3: "redact known patterns, minimize retention" |
| D7 | Adopt CC-RETENTION-001; choose the off-host destination and schedule for the consistent DB+blob backup (built, CC-015); build a deletion and revocation ledger kept outside the database | P-BKP, still `PROPOSED_NOT_IMPLEMENTED` |

Until those decisions are made, the code keeps everything listed above unless an operator runs the expiry (section 7b), and this document is the record of that.
