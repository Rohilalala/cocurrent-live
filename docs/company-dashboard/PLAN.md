# Company Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. The human chose native execution in one session, no subagents (2026-09-23).

**Goal:** Build the company dashboard of SPEC.md (companies, teams, projects, context collections on the approved-spec engine, human approval, conversations, collaboration views) with native-session parity, one reviewable vertical slice at a time.

**Architecture:** A new `apps/server/src/company/` module adds one authorization check and the dashboard routes on the existing `/pilot/v1` listener, reusing `collab/spec.ts` for drafts, review and approval. A new hand-built `apps/dashboard` (Vite + React, plain CSS) replaces `apps/web` and is served by the existing static handler. MCP tools and CLI commands call the same routes.

**Tech Stack:** TypeScript, Fastify 5, PostgreSQL (node-postgres), Vitest; React 19 + Vite, plain CSS, `@hugeicons/react` + `@hugeicons/core-free-icons`, `@fontsource-variable/geist`, `geist-mono`, `lexend-giga`.

**Spec:** `docs/company-dashboard/SPEC.md`

**Deliberate deviation from the plan template:** Slice 1 is specified to code. Slices 2-6 are specified to exact files, interfaces and test cases, and each is detailed to code-level steps immediately before it is built (recorded in STATE.md), because writing every UI component twice would add no safety.

## Global Constraints

- No agent or device approves, rejects, or changes members, roles, the approver or settings (SPEC D2, D10).
- Approval only by the designated approver, in the dashboard, with a password, bound to digest and expected revision (D2, D3).
- The operator (`is_product_admin`) reads no company content (D4); company admins read content only as project members (D5).
- Out-of-scope reads answer NOT_FOUND, never FORBIDDEN.
- Approved collections are the only authoritative context; teammate shares are labelled "shared by a teammate, not approved context" (D7).
- Migrations are append-only (`apps/server/migrations/0015…`); never edit an applied file.
- No component library in `apps/dashboard`; fonts Geist, Geist Mono, Lexend Giga (wordmark); icons Hugeicons stroke-rounded, strokeWidth 1.5 (D16).
- No new root dependency without recording it in STATE.md; `apps/dashboard` is its own workspace package.
- Every commit: no AI trailers; author is the repository identity.
- Nothing deployed, pushed to main, or merged.

## Review Focus

- **One person in two companies:** switching company must never show the other company's projects, records, threads or search hits, including cached client state. Test in Task 1.4 and Task 1.7.
- **The approver loses the role:** when the approver is removed from the project or made a viewer, the approver slot must read as empty and approval must be refused, not granted to a stale holder. Test in Task 2.4 and Task 4.3.
- **Approve while a newer proposal exists:** approving a proposal whose base is no longer current must refuse with REVISION_CONFLICT and the UI must say "a newer revision was approved; review again". Test in Task 2.4.
- **A very large approved revision:** delivery must refuse or reference, never silently cut, and the collection list must stay usable at hundreds of records. Test in Task 3.2.
- **A disabled account mid-session:** a disabled user's session, devices and password re-check stop working immediately. Test in Task 4.5.

---

## File structure

Server (`apps/server/src/company/`, each with one responsibility):

| File | Responsibility |
|---|---|
| `access.ts` | `resolveAccess(db, actor, projectId)`, `companyAccess(db, userId, orgId)`, pure `can(access, action)`; the permission matrix |
| `settings.ts` | settings schemas per scope, defaults, validation, history writes |
| `companies.ts` | `/me/companies`, company projects list, create project (company admin) |
| `collections.ts` | collection mapping (kinds → collection), list, record read, search |
| `drafts.ts` | draft CRUD, record edits, documents, submit → `proposeSpec` |
| `review.ts` | proposal review read, approve (password), reject (password + reason), request approval |
| `members.ts` | company members, project members, access requests, approver appointment |
| `teams.ts` | team tree, moves, managers |
| `threads.ts` | conversations |
| `rooms.ts` | room list/detail projections, create/close |
| `operator.ts` | operator console and support actions |
| `routes.ts` | registers the above under `/pilot/v1`, shared helpers |

Client (`apps/dashboard/src/`): `api.ts` (fetch client), `router.ts` (History API router), `session.tsx` (auth state), `ui/` (hand-built primitives: `Icon.tsx`, `Section.tsx`, `Tray.tsx`, `Buttons.tsx`, `Marks.tsx`, `Dialog.tsx`, `States.tsx`), `shell/` (`Sidebar.tsx`, `Header.tsx`, `CommandPalette.tsx`), `pages/` (one file per route), `styles/` (`tokens.css`, `base.css`, one CSS file per area).

---

## Slice 1: navigation, authenticated access, one collection end to end

### Task 1.1: Migration 0015 (tenancy, settings, spec extensions)

**Files:**
- Create: `apps/server/migrations/0015_company.sql`
- Test: `apps/server/test/company-migration.integration.ts`

**Interfaces:** Produces the tables and columns of SPEC §4 used by every later task.

- [ ] **Step 1: Write the failing test** — after `migrate(pool)` on a fresh schema: the tables `pilot_company_members`, `pilot_teams`, `pilot_team_members`, `pilot_team_managers`, `pilot_project_access_requests`, `pilot_settings`, `pilot_settings_history`, `collab_lead_appointments`, `collab_spec_documents`, `collab_spec_drafts`, `pilot_threads`, `pilot_thread_messages`, `pilot_thread_reads`, `pilot_operator_actions` exist; `pilot_memberships` accepts `authority = 'viewer'` and refuses `'owner'`; `pilot_users.disabled_at` exists; a seeded organization's creator and every seeded project member are company members after the data migration (seed rows first on a schema migrated to 0014, then apply 0015).
- [ ] **Step 2: Run it to see it fail** — `COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project integration test/company-migration.integration.ts` → FAIL (relation does not exist).
- [ ] **Step 3: Write the migration** (full SQL in the file; key statements):

```sql
CREATE TABLE pilot_company_members (
  organization_id UUID NOT NULL REFERENCES pilot_organizations (id),
  user_id         UUID NOT NULL REFERENCES pilot_users (id),
  role            TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  added_by        UUID REFERENCES pilot_users (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
ALTER TABLE pilot_memberships DROP CONSTRAINT pilot_memberships_authority_check;
ALTER TABLE pilot_memberships ADD CONSTRAINT pilot_memberships_authority_check
  CHECK (authority IN ('pm', 'member', 'viewer'));
ALTER TABLE pilot_users ADD COLUMN disabled_at TIMESTAMPTZ;
INSERT INTO pilot_company_members (organization_id, user_id, role)
  SELECT id, created_by, 'admin' FROM pilot_organizations ON CONFLICT DO NOTHING;
INSERT INTO pilot_company_members (organization_id, user_id, role)
  SELECT DISTINCT p.organization_id, m.user_id, 'member'
    FROM pilot_memberships m JOIN pilot_projects p ON p.id = m.project_id
  ON CONFLICT DO NOTHING;
```

- [ ] **Step 4: Run it to see it pass.**
- [ ] **Step 5: Commit** — `git commit -m "Company dashboard: migration 0015 for companies, teams, settings, drafts and conversations"`.

### Task 1.2: The authorization check

**Files:**
- Create: `apps/server/src/company/access.ts`, `apps/server/src/company/AGENTS.md`
- Test: `apps/server/test/company-access.test.ts` (unit, exhaustive matrix)

**Interfaces:**
- Produces:

```ts
export type ProjectRole = "pm" | "engineer" | "viewer";
export type CompanyRole = "admin" | "member";
export type Actor =
  | { kind: "user"; userId: string; isOperator: boolean; sessionId: string }
  | { kind: "device"; userId: string; deviceId: string; projectId: string };
export interface Access {
  actor: Actor;
  organizationId: string;
  projectId: string;
  companyRole: CompanyRole | null;
  projectRole: ProjectRole | null;
  isApprover: boolean;
  settings: ProjectSettings;
}
export type Action =
  | "project.read" | "project.search" | "draft.write.requirements" | "draft.write.technical"
  | "draft.submit" | "approval.request" | "approval.decide" | "share.write" | "thread.write"
  | "room.create" | "room.close" | "room.join" | "members.manage.engineers"
  | "members.manage.pms" | "approver.appoint" | "settings.project.write";
export function can(access: Access, action: Action): boolean;
export async function resolveAccess(db: Queryable, actor: Actor, projectId: string): Promise<Access>; // NOT_FOUND when the actor has no access
```

- [ ] **Step 1: Write the failing unit test** — a table over every role × action × actor kind asserting SPEC §5 exactly, including: operator never `project.read`; company admin without project role never `project.read`; viewer only `project.read`/`project.search`; device never `approval.decide`, `members.*`, `approver.appoint`, `settings.project.write`, `thread.write`, `room.close`; engineer `draft.write.technical` yes, `draft.write.requirements` no; `approval.decide` only for `isApprover && actor.kind === "user"`; room actions follow `settings.rooms` defaults.
- [ ] **Step 2: Run it to see it fail** (module missing).
- [ ] **Step 3: Implement `can()`** as one `switch` over `action` with the rules above, and `resolveAccess` as one query joining `pilot_projects`, `pilot_company_members`, `pilot_memberships`, `collab_project_leads` and `pilot_settings` (scope project).
- [ ] **Step 4: Run it to see it pass.**
- [ ] **Step 5: Commit.**

### Task 1.3: Operator isolation in the existing pilot routes (D4, D5)

**Files:**
- Modify: `apps/server/src/pilot/auth.ts` (`requireProjectAccess`: a non-member operator gets NOT_FOUND; `canPublish` no longer true for a non-member operator; a disabled user is refused in `requireBrowserUser` and `requireDevice`), `apps/server/src/pilot/routes.ts` (`POST /projects` and `POST /projects/:id/members` move to company admin, and PM for engineer/viewer; `GET /organizations`, `GET /projects` list only the caller's companies and projects; the operator keeps `POST /users` and `POST /organizations`, which now also records the first company admin via `firstAdminUserId`)
- Test: update `apps/server/test/pilot.integration.ts` to the new flow (operator creates the company and its first admin; the company admin creates the project and members) and add `apps/server/test/company-isolation.integration.ts` (operator reads of knowledge, notes, files, context preview, members and activity of a company project all answer 404).

- [ ] Steps: failing isolation test → change `requireProjectAccess` → update pilot.integration.ts expectations that relied on operator content access (list each changed assertion in STATE.md) → all pilot suites green → commit.

### Task 1.4: Company, project and collection read routes

**Files:**
- Create: `apps/server/src/company/routes.ts`, `companies.ts`, `collections.ts`
- Modify: `apps/server/src/pilot/routes.ts` (register `registerCompanyRoutes`)
- Test: `apps/server/test/company-routes.integration.ts`

**Interfaces:**
- `GET /pilot/v1/me` → `{ user, companies: [{ id, name, role, projects: [{ id, name, role, isApprover }] }], isOperator }`
- `GET /pilot/v1/projects/:projectId/overview` → `{ project, activeRevision: number | null, collections: [{ key, title, count }], attention: [...], health: {...}, activity: [...] }`
- `GET /pilot/v1/projects/:projectId/collections/:key` → `{ revision, records: [{ id, kind, title, summary, tags }] }`
- `GET /pilot/v1/projects/:projectId/records/:recordId` → `{ record, revision, approvedBy, approvedAt, relations, history: [{ revision, approvedBy, approvedAt, changed: boolean }] }`
- `GET /pilot/v1/projects/:projectId/search?q=` → `{ hits: [{ type: "record" | "document" | "thread", id, title, snippet, collection }] }`
- `collections.ts`: `export const COLLECTIONS = [{ key: "requirements", kinds: ["requirement", "acceptance"] }, { key: "architecture", kinds: ["component", "constraint"] }, { key: "contracts", kinds: ["contract"] }, { key: "decisions", kinds: ["decision"] }, { key: "tasks", kinds: ["task", "check"] }, { key: "reference", kinds: [] }]` and `collectionOf(kind)`.

- [ ] Steps: failing route tests (member reads; viewer reads; non-member company admin 404; other company 404; operator 404; unknown collection 404; search never returns another project's hit; a user in two companies sees each company's projects only under that company) → implement → pass → commit.

### Task 1.5: `apps/dashboard` package, design system and shell

**Files:**
- Create: `apps/dashboard/{package.json,tsconfig.json,vite.config.ts,index.html,AGENTS.md}`, `src/main.tsx`, `src/api.ts`, `src/router.ts`, `src/session.tsx`, `src/ui/*`, `src/shell/*`, `src/styles/*`
- Delete: `apps/web/` (D16) and its references in `docs/REPOSITORY-MAP.md`, `CONTRIBUTING.md`, `infra/Dockerfile`, `infra/compose.product.yaml`, `apps/server/src/pilot-serve-cli.ts` comment, `onboarding/TROUBLESHOOTING.md`
- Modify: `apps/server/src/pilot/static.ts` (history fallback to `index.html`, `.woff2` already allowed)
- Test: `apps/dashboard/test/router.test.ts`, `api.test.ts`

- [ ] Steps: failing router/api unit tests (route matching, `NOT_FOUND` and `UNAUTHENTICATED` mapping, no credential stored client-side) → implement the design system (tokens from the approved sample), sign-in page, company/project picker, sidebar, header with ⌘K, empty/loading/error states → build → commit.

### Task 1.6: Overview, collection and record pages

**Files:** `apps/dashboard/src/pages/{Overview,Collection,Record,SignIn,Pick}.tsx`

- [ ] Steps: pages render server data only (no optimistic success); record page shows "Active revision N, approved by X on date" and history; browser check against a seeded server with screenshots → commit.

### Task 1.7: Seed script and slice-1 browser verification

**Files:** `scripts/dashboard/seed-demo.mjs` (labelled fixture: operator, one company, admin, PM, approver, engineer, viewer, second company, one approved revision) and STATE.md entry.

- [ ] Steps: seed → drive the dashboard as each role → record screenshots and the isolation observations (the second company never appears for a first-company member) → commit.

---

## Slice 2: drafts, comparison and human approval

- **Task 2.1** `drafts.ts` + routes: `POST /projects/:id/drafts` (from active revision), `GET/PUT .../drafts/:draftId` (title), `PUT .../drafts/:draftId/records/:recordId`, `DELETE .../records/:recordId` (retire), `PUT .../drafts/:draftId/documents` (reference text → sha256, stored in `collab_spec_documents`), `POST .../drafts/:draftId/submit` → `proposeSpec`. Tests: engineer cannot edit requirement records; viewer cannot create; submit returns `proposalDigest`; a draft never changes the active revision.
- **Task 2.2** `review.ts`: `GET /projects/:id/proposals`, `GET .../proposals/:proposalId` (review with diff, `affectedTaskIds` and the rooms/sessions holding those tasks). Tests: diff and impact equal `reviewSpecProposal`'s; non-members 404.
- **Task 2.3** `collab/spec.ts`: `approveSpecProposal` accepts `approval: { surface: "browser"; sessionId: string }` and stores it; new `rejectSpecProposal(pool, principal, { pilotProjectId, proposalId, expectedProposalDigest, reason })`. Tests: existing collab-spec suite green; rejection by non-approver FORBIDDEN; rejection of a non-pending proposal refused; reason required.
- **Task 2.4** routes `POST .../proposals/:proposalId/approve` `{ expectedProposalDigest, expectedRevision, password }` and `/reject` `{ expectedProposalDigest, reason, password }`, browser only, password verified and rate limited; `POST .../proposals/:proposalId/request-approval` (any drafter, device allowed) → `{ proposalDigest, link }` and an activity row. Tests: device 403/404; wrong password 401 and nothing stored; stale digest DIGEST_MISMATCH; newer approved revision REVISION_CONFLICT; approver removed → NO_DESIGNATED_LEAD; approval records surface and session.
- **Task 2.5** dashboard: Drafts list, draft editor (record form per kind, reference document editor), Review page (diff table in blue pencil, affected tasks and sessions, approve/reject dialog with password for the approver, "request approval" for others). Browser check and screenshots.

## Slice 3: native sessions use the same approved context

- **Task 3.1** device routes: the collection, record, search, draft, submit and request-approval routes accept a device actor through `resolveAccess` (never approve/reject).
- **Task 3.2** delivery: `buildContextBundle` gains the approved-context section (role-relevant records of the active revision, mandatory; reference documents listed); knowledge delivered only when no approved revision exists. Tests: role filtering; large revision refuses with CONTEXT_TOO_LARGE rather than cutting; knowledge suppression.
- **Task 3.3** MCP tools `cocurrent_collections`, `cocurrent_search`, `cocurrent_record`, `cocurrent_draft`, `cocurrent_propose`, `cocurrent_request_approval`, `cocurrent_threads` (read), `cocurrent_share`; tool list test asserts no approving tool.
- **Task 3.4** CLI: `cocurrent-pilot context list|search|show`, `draft`, `propose`, `share`.
- **Task 3.5** knowledge and pilot proposals closed to new writes (`KNOWLEDGE_RETIRED`), one-time `POST /projects/:id/drafts/from-knowledge`.

## Slice 4: membership, teams, approver, settings, operator

- **Task 4.1** `members.ts`: company members (admin), project members (admin; PM for engineer/viewer), access requests (request, approve, decline). Tests per D12.
- **Task 4.2** `teams.ts`: tree read, create/rename/move team, move person, managers; moves outside a manager's subtree refused. Tests per D13.
- **Task 4.3** approver appointment route (admin, human, target must be PM or engineer) with history; demotion or removal clears the slot. Update `test/collab-authority.test.ts` (HD-A decided: the appointment module is the one production writer).
- **Task 4.4** `settings.ts`: four scopes, closed schemas, defaults, history; room policy consumed by `can()`; join policy from settings replaces `JOIN_POLICY_UNDECIDED` in production (update the collab-authority test for HD-B).
- **Task 4.5** `operator.ts`: console aggregates (counts only), create company + first admin, restore admin, reset password, sign out everywhere, revoke devices, disable; actions visible to the company's admins.
- **Task 4.6** dashboard: People and teams (tree with drag and drop plus "Move to…"), members, requests, approver, Settings pages, Operator console.

## Slice 5: conversations, sharing, rooms and verification views

- **Task 5.1** `threads.ts` + pages: threads list/create/reply (browser only), subject links, unread state.
- **Task 5.2** teammate sharing: notes by PMs and engineers (setting), team audience, labelled optional delivery.
- **Task 5.3** `rooms.ts`: room list and detail projections (participants, presence, claims, conflicts, handoffs, verification via `roomVerificationView`), create (PM, pins), close (dashboard, PM).
- **Task 5.4** Overview attention/health/activity wired to real data; no "all green" while required checks are missing, failed or stale.

## Slice 6: usability, accessibility, isolation, readiness

- **Task 6.1** keyboard pass (focus order, visible focus, dialog focus trap, tree keyboard moves), reduced motion, contrast check.
- **Task 6.2** isolation suite across every read path (search, files, delivery, verification, threads) for operator, other company, other project, viewer, device.
- **Task 6.3** full gates, STATE.md evidence, pilot-readiness notes (what is proven, what is not), amend R04 and DECISIONS.md text for D2/D3/D9.
