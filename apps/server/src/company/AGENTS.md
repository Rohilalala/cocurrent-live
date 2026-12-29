# Purpose
The company dashboard's server side (docs/company-dashboard/SPEC.md): one authorization check (`access.ts`) and the routes for companies, teams, projects, collections, drafts, review and approval, conversations, settings, rooms and the operator console, all under `/pilot/v1` and all reusing the approved-specification engine in `../collab/spec.ts`.

# Run / test
From `apps/server`: `corepack pnpm exec vitest run --project unit test/company-access.test.ts` (offline). Route suites: `COCURRENT_TEST_DATABASE_URL=… corepack pnpm exec vitest run --project integration test/company-*.integration.ts` against a disposable database (run `corepack pnpm build` at the root first; the tests import built workspace packages).

# Debug
A refused request answers NOT_FOUND when the caller may not know the thing exists, and FORBIDDEN only to a caller who can already see it. `can()` is pure: read the failing cell in `test/company-access.test.ts` before touching a route.

# Landmines
- Every route calls `resolveAccess` then `can`. Never check a role inline in a route; the matrix lives in one place.
- A device acts for its owner in ONE project (`actor.projectId`). `resolveAccess` refuses any other project, and `can` refuses every authority change, decision, room close and thread post for a device, whatever the owner's role.
- Stored project authority `'member'` is the engineer role (migration 0015 kept the name). Map it with `roleOf`; never compare against `"engineer"` in SQL.
- The approver flag holds only while the holder is a PM or engineer of the project; a viewer or non-member approver decides nothing.
- The operator (`is_product_admin`) gets no project access here; operator actions live in `operator.ts`. The console is NOT_FOUND to anyone else and returns counts and admins, never content. Acts that grant access (restore admin, reset password, enable) re-check the operator's own password (`confirmPassword` in `../pilot/auth.ts`); disabling also signs the person out so enabling cannot revive an old session. Each act writes one `pilot_operator_actions` row per company the person belongs to.
- A company admin who is not a project member may MANAGE it (members, the approver, settings) but reads nothing (D5): `projectAccess` answers FORBIDDEN, not NOT_FOUND, only for those management actions. Reads stay NOT_FOUND.
- `company/approver.ts` is the only writer of `collab_project_leads` (`clearApproverIfHeldBy` for membership changes). Take the project row, then the lead row: approval takes the lead row first and never the project row.
- Every route calls `projectAccess` (routes.ts), which is `resolveAccess` + `can` for a browser session or a device. Engine refusals go through `specError`: the engine code rides as the first detail of a CONFLICT.
- Spec proposals are `/projects/:id/spec/proposals`. `/projects/:id/proposals` is the frozen pilot-knowledge contract; never route there.
- Only `review.ts` may import `approveSpecProposal`/`rejectSpecProposal` (`test/collab-authority.test.ts`). A decision needs a human session, `can(approval.decide)` and the password right now (`requireDecider`); a wrong password is FORBIDDEN, never 401, because the dashboard treats 401 as signed out.
- A draft is edited only by its author, under its row lock (`edit` in drafts.ts). Every edit must leave the graph schema-valid; approval-readiness is reported as diagnostics, not enforced.
- Every draft write (record, retire, document, title, submit) carries `version`, is checked against the locked row (`requireVersion`) and moves it on by one (migration 0018); a stale one is CONFLICT whose first detail is `DRAFT_CHANGED`, checked after the author and the state (a submitted draft answers "already submitted"). A browser must send it. A device may leave it out and is then unchecked, as before: only bridges built from this version on (whose `cocurrent_draft`/`cocurrent_propose` require it) are protected; an older bridge can still overwrite a record the person just saved. `updated_at` is no substitute: it is the transaction's start time and reaches the browser in milliseconds.
- Submit runs `proposeSpec` on its own locked client: holding the row lock while waiting for a second pool connection exhausted the pool (10) under parallel submits.
- Accepted limits of the draft version: it covers the whole draft, so a change to an unrelated record elsewhere refuses a save until the person loads the current version, and the dashboard does not show what changed. After a database restore or a rollback below 0018, an open tab's version can be ahead of the server's or meaningless to it.
- Stored documents are content-addressed and immutable (a trigger refuses changes). Anchors are lines that are exactly `[ANCHOR]` (`anchorsOf`).

- Threads (`threads.ts`, D15): PMs and engineers post in a browser; viewers and devices read. A subject (`record:`, `draft:`, `proposal:`, `room:`) is checked against this project when the thread opens and resolved again on every read. Only a browser read marks a thread read. Thread text is never delivered to sessions and search labels it `type: "thread"`.
- Teammate shares (`sharing.ts`, D7) are pilot notes: one store, one delivery path. Engineers' shares are OPTIONAL in delivery (`pilot/context.ts`): whole when they fit, otherwise named with a reference, so a teammate can never make another member's context refuse. PM and admin notes stay mandatory, as M8 accepted. `sharing.deliverToSessions = false` keeps notes and shared file excerpts out of delivery. Team shares reach the team's subtree and the author; the team id is a reference, not a foreign key, so a deleted team's shares reach only their author.
- Rooms (`rooms.ts`): the detail view is a human, read-only projection built from the engine's own pieces (`roomVerificationView`, `activeClaims`, `contributionsOf`, `planSteps`) in one snapshot; it never shows message bodies, which are addressed between sessions. Close never releases claims. Release (HD-C, decided 2026-09-24) is its own act: `room.release` is a PM in a browser session, whatever `rooms.close` lists; only for a participant the view shows as absent (the same `presenceOf` window; before the first heartbeat the join counts), never while an open handoff offer holds its claims, with a 1-500 character reason in the activity log. It runs `endParticipation` (collab/lifecycle.ts), the same code as `project.leave`, so a release and a leave can never differ.
- The delivered text is budget-sensitive: `collab-delivery.integration.ts` A63 (f) sits within a few dozen characters of the connector budget. Any added wording in the project bundle (headers, per-item lines) must be paid for, or that test drops a notice.
- Audit tables are append-only by trigger (migration 0021): a test that tidies one up uses `purgeAudit` (test/support/audit-purge.ts), and no product code calls `cocurrent_allow_audit_purge()`. Every change to company membership, a company role or a team writes `pilot_company_history` through `recordCompanyChange` in the SAME transaction, and only when something changed.

- The overview lists 20 open rooms (`overview.ts`): each verdict comes from `roomVerificationView` with `verification.checks`, and `all_passing` needs every open room listed and passing; past 20 it answers `more`.

- `checks.ts` (CC-012): approval of the configured check (`requireDecider`, then one transaction under the lead lock). An approval is never deleted or repeated; `approvalOf` is the one reading of "approved", always filtered by project. `rooms.ts` pins only with its `profileId`.

# Last updated
2026-12-25
