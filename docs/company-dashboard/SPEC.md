# Company dashboard: design specification

Status: agreed with the human on 2026-09-23 (decisions D1-D16 below are their answers). Branch `codex/company-dashboard`, based on `codex/mcp-collaboration` at `3cefa7f`. Not deployed, not merged, not production readiness.

## 1. Purpose

Find the right context, understand its status, propose or review a change, and see what needs attention, for companies with teams and projects, from a restrained web dashboard **and** from native Claude Code and Codex sessions. The dashboard is a second client of one server API; native clients stay the coding surface.

Out of scope: connections to real databases (separate proposal), public multi-tenant SaaS readiness, deployment.

## 2. Decisions

| ID | Decision |
|---|---|
| D1 | A context collection is a named section of the project's **single** approved-specification lineage. One active approved revision per project; approval stays digest-bound; rooms, stale-context checks, impact and delivery work unchanged. |
| D2 | Sessions **request** approval; a human **confirms in the dashboard** with a password re-check. No MCP tool or device credential approves, rejects, or changes members, roles, the approver or settings. R04 and DECISIONS.md are amended to say so; HD-D is closed (browser surface). |
| D3 | Exactly one designated approver per project (the existing `collab_project_leads` row), appointed or replaced by a company admin in the dashboard. The approver must be a PM or engineer of the project; every appointment is recorded with who, when and the previous holder. HD-A is closed. |
| D4 | The Cocurrent operator (`is_product_admin`) is operator-only: company-level overview and support actions, never company content. |
| D5 | Company admins manage membership, teams, projects and the approver, but read project content only as project members. Adding themselves is allowed and recorded. |
| D6 | Teams organize people and speed up bulk actions; they grant nothing. Access always comes from an explicit project membership (one role per project). |
| D7 | Approved collections are the only authoritative context. PM-published pilot knowledge and pilot proposals close to new writes after a one-time import into a draft; their history stays readable. Any PM or engineer (per project setting) may **share context with teammates**: labelled "shared by a teammate, not approved context", bounded in delivery, never authoritative. |
| D8 | Approved context is delivered at project level to every authorized session (the member's role-relevant records of the active revision). Rooms remain for coordinated work (claims, conflicts, handoff, combined verification). |
| D9 | Room policy is a project setting. Defaults: PMs create rooms (dashboard or session), PMs close rooms (dashboard only), PMs and engineers join, viewers never join. HD-B is closed. |
| D10 | Settings exist at four levels (personal, team, project, company). Fixed rules (Section 5) are never settings. Every settings change is a human dashboard action, recorded with before and after. |
| D11 | Project settings are edited by the project's PMs and company admins; appointing the approver is admin-only. |
| D12 | PMs manage engineer and viewer membership of their project (approve access requests, add, switch, remove). Only company admins add people to the company, make someone a PM, or appoint the approver. |
| D13 | The team view is a drag-and-drop tree (company, teams, sub-teams, people) with a keyboard "Move to" equivalent. Admins edit the whole tree; team managers (appointed by admins) edit their own subtree. |
| D14 | Everything the dashboard does, except approval and authority changes, is also available from native sessions through MCP tools and `cocurrent-pilot` commands, enforced by the same server check. |
| D15 | Human conversations: any project member (not viewers) opens a thread, optionally about a record, draft, proposal or room. Only people post; an agent may read threads its person can see. Threads are never approved context. |
| D16 | The UI is hand-built (no component library): Geist and Geist Mono (Lexend Giga for the wordmark), Hugeicons stroke-rounded at 1.5, small uppercase monospace section labels with hairline rules, white cards on grey trays. The earlier `apps/web` is removed and replaced by `apps/dashboard`. |

Simplification recorded here: the password re-check is required **on each** approve or reject request, so the re-check "window" setting from the Q&A is unnecessary and is not built.

## 3. Architecture

```
apps/dashboard  (Vite + React, plain CSS)  ──HTTP, same origin, session cookie──┐
native session  (MCP bridge, hooks, CLI)   ──HTTP, device credential───────────┤
                                                                                ▼
apps/server  /pilot/v1
  pilot/*        existing: users, sessions, devices, pairing, notes, files, context delivery
  company/*      NEW: access (one authorization check), companies, teams, projects, collections,
                 drafts, reviews, approval, threads, settings, rooms, operator console
  collab/*       existing engine: spec store + approval transaction, rooms, delivery, verification
```

- **One authorization check** (`apps/server/src/company/access.ts`): `projectAccess(db, actor, projectId)` resolves company role, project role, approver flag and project settings in one snapshot; a pure `can(access, action)` answers every permission in the matrix. Browser routes, device routes and MCP-backed routes all call it. Out-of-scope reads answer NOT_FOUND, never FORBIDDEN (existing pattern), so existence is not revealed.
- **No second source of truth.** Collections read the approved revision through `readApprovedSpec`; drafts become proposals through `proposeSpec`; review uses `reviewSpecProposal`; approval uses `approveSpecProposal` extended with approval metadata; rejection is a new `rejectSpecProposal` in the same module and transaction style.
- **Static serving** stays `apps/server/src/pilot/static.ts` (strict CSP, same origin); `COCURRENT_PILOT_WEB_DIR` points at `apps/dashboard/dist`.

## 4. Data model (append-only migrations from 0015)

- `pilot_company_members (organization_id, user_id, role 'admin'|'member', added_by, created_at)`. Data migration: each organization's creator becomes an admin; every project member becomes a company member.
- `pilot_memberships.authority` gains `'viewer'`. Stored `'member'` is the **engineer** role (kept to avoid churn in existing consumers; the dashboard API names it `engineer`). Adding a project member requires company membership.
- `pilot_users.disabled_at` (operator support action); a disabled user cannot sign in and their sessions and devices stop authenticating.
- `pilot_teams (id, organization_id, parent_id, name, position, settings)`, `pilot_team_members`, `pilot_team_managers`.
- `pilot_project_access_requests (project, user, requested role engineer|viewer, state pending|approved|declined, decided_by, decided_at)`.
- `pilot_settings (scope company|project|team|user, scope_id, settings JSONB, revision)` and `pilot_settings_history (scope, scope_id, before, after, changed_by, changed_at)`. Settings are validated against a closed schema per scope.
- `collab_lead_appointments (pilot_project_id, lead_user_id, previous_lead_user_id, appointed_by, appointed_at)`.
- `collab_spec_revisions` gains `approval_surface 'browser'`, `approval_session_id`; `collab_spec_proposals` gains `rejected_by`, `rejected_at`, `rejection_reason` (state `rejected` already exists).
- `collab_spec_documents (pilot_project_id, sha256, content, byte_size, created_by)`: text of reference documents, content-addressed and immutable; a graph `sources` entry names it by sha256.
- `collab_spec_drafts (id, pilot_project_id, author_user_id, base_revision, title, graph, state open|proposed|discarded, proposal_id)`: an editable working copy that becomes a proposal on submit.
- `pilot_threads (id, project_id, title, subject_ref, created_by)`, `pilot_thread_messages (thread_id, author_id, body)`, `pilot_thread_reads (thread_id, user_id, last_read_at)`.
- `pilot_operator_actions (organization_id, action, actor, detail, at)`: visible to that company's admins.
- `pilot_notes.author_authority` gains `'engineer'` and notes gain an optional team audience (teammate sharing, D7).

## 5. Permission matrix

Roles: **Operator** (D4), **Company admin**, **PM**, **Engineer**, **Viewer**, the **Approver** grant (D3, held by a PM or engineer), and a **Device** acting for its owner in one project. "M" means only as a project member (D5).

| Action | Operator | Co. admin | PM | Engineer | Viewer | Approver | Device (agent) |
|---|---|---|---|---|---|---|---|
| Operator console (aggregates), create company + first admin, restore admin, reset password, sign out everywhere, revoke devices, disable account | yes | - | - | - | - | - | never |
| Company members, make PM, appoint approver, create project | - | yes | - | - | - | - | never |
| Engineer and viewer membership, access requests | - | yes | own project | - | - | - | never |
| Team tree | - | whole tree | managed subtree (as team manager) | managed subtree | - | - | never |
| Project settings | - | yes | yes | - | - | - | never |
| Personal settings | own | own | own | own | own | own | never |
| Read collections, records, history, rooms, checks, activity, threads | - | M | yes | yes | yes | yes | owner's project |
| Search | - | M | yes | yes | yes | yes | owner's project |
| Create or edit a draft, submit a proposal | - | M | yes | yes (technical and contract records; requirements are PM-only) | - | yes | yes, as its owner |
| Request approval (get digest and link) | - | M | yes | yes | - | yes | yes |
| Approve or reject an exact revision | - | - | - | - | - | yes, in the dashboard with password | **never** |
| Share teammate context | - | M | setting (default yes) | setting (default yes) | - | per role | as its owner |
| Open a thread or reply | - | M | yes | yes | - | yes | never (read only) |
| Create room | - | M | setting (default yes) | setting (default no) | - | per role | setting (default yes, PMs) |
| Close room | - | M | setting (default yes) | - | - | per role | never |
| Join room | - | M | setting (default yes) | setting (default yes) | never | per role | per role |

Fixed rules, never settings: no agent or device approves or changes authority; approval only by the designated approver, in the dashboard, with a password, bound to digest and revision; viewers are read-only; company and project isolation for every read path (search, files, delivery, verification); the operator sees no content; shared context is never authoritative.

## 6. Native parity (D14)

MCP tools (bridge `packages/adapters/src/pilot-mcp-server.ts`), each backed by the same HTTP route the dashboard uses: `cocurrent_collections`, `cocurrent_search`, `cocurrent_record`, `cocurrent_draft` (create or edit records in a draft), `cocurrent_propose`, `cocurrent_request_approval` (returns digest and dashboard link), `cocurrent_threads` (read only), `cocurrent_share`. `cocurrent-pilot` gains `context`, `draft`, `propose` and `share` subcommands. There is no approving, member, role or settings tool.

## 7. Delivery (D7, D8)

- The project-level bundle gains an **approved context** section: the active revision's records relevant to the member's task role (records tagged `role:<task role>` plus untagged records), mandatory and never silently shortened (R05); reference documents are listed by title with a `cocurrent_record` hint.
- Pilot knowledge is delivered only while the project has no approved revision.
- Teammate shares (notes, shared files) are optional, labelled "shared by a teammate, not approved context", and budgeted with explicit references when they do not fit.
- Room delivery (declared-intent task context) is unchanged.

## 8. UI (D16)

Routes: sign-in; company and project picker; project **Overview** (needs your attention, project health, recent activity); **Collections** (list, record, history); **Drafts** and **Review** (diff, affected tasks and sessions, approve/reject dialog with password for the approver, "request approval" for others); **Conversations**; **Rooms** (participants, ownership, presence, conflicts, handoffs, verification, coverage, freshness); **Checks**; **Activity**; **People and teams** (company tree with drag and drop, project members, access requests, approver); **Settings** (project, company, team, personal); **Devices** and **Pair a device** (`/devices/pair`: the code is typed, never taken from the address; preview, then a separate approval); **Operator** console. Keyboard reachable throughout; loading, empty and error states on every view; no "all green" while any required check is missing, failed or stale.

**Checks** (CC-012). The check itself comes from the operator's checks file (one entry per project); nobody types or proposes it in the dashboard. Every member reads it on `/p/:id/checks`: covered requirements, command, image, limits, harness file text, digest, approval. Approval is the approver's, with password, bound to the digest (`POST /projects/:id/checks/approve`). A room takes the approved check and a starting commit of the configured branch when it is opened (by whoever may open rooms, no password), or once later (`POST /projects/:id/rooms/:roomId/pins`); pins never change. A coding session never chooses the commit, and reading a check, listing commits and setting a room up need the dashboard.

## 9. Testing

- Unit: the full permission matrix for `can()`, settings schemas, the approval request shape, collection mapping, delivery rendering.
- Integration (disposable PostgreSQL): every new route; isolation (cross-company, cross-project, operator, viewer, device) for reads, search, files, delivery and verification; approval with and without password, stale digest, non-approver; appointment history; drag-and-drop moves within and outside a managed subtree.
- Existing suites stay green; tests whose asserted behaviour D4/D5/D7/D9 deliberately changed are updated and listed in STATE.md.
- Browser: the dashboard driven end to end against a seeded local server, with screenshots recorded in STATE.md.

## 10. Build order

1. Company and project navigation, authenticated access and one collection end to end.
2. Drafts, version comparison and real human approval.
3. Native-session use of the same approved context (tools, CLI, delivery).
4. Membership, teams tree, approver appointment and settings; operator console.
5. Conversations, teammate sharing, rooms and verification views.
6. Usability, accessibility, isolation testing and pilot-readiness notes.

Each slice establishes its permission enforcement before exposing any screen.
