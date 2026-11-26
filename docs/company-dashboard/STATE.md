# Company dashboard: state and evidence

The evidence record for [SPEC.md](SPEC.md) and [PLAN.md](PLAN.md). Each slice adds what was built, how it was checked, and what it deliberately leaves open. Nothing here is deployed, pushed to main or merged, and nothing here claims the product is ready to run as a public multi-tenant service.

## Slices

| Slice | Status | Commits |
|---|---|---|
| 1. Navigation, authenticated access, one collection end to end | Built and checked | `550d800`..`938af22` |
| 2. Drafts, comparison and human approval | Built and checked | `0a0f504`..`791afcf` |
| 3. Native sessions on the same approved context | Built and checked | `e65f3d5`..(this entry) |
| 4. Members, teams, approver appointment, settings, operator console | Not started | |
| 5. Conversations, teammate sharing, rooms and verification views | Not started | |
| 6. Usability, accessibility, isolation suite, readiness notes | Not started | |

## Slice 1

### What exists

- Migration `0015_company.sql`: company membership, the `viewer` project role, disabled accounts, teams, access requests, settings at four scopes with history, approver appointment history, approval and rejection metadata on spec revisions and proposals, stored reference documents, drafts, conversations and operator actions. Tables for later slices exist but have no routes yet.
- `apps/server/src/company/access.ts`: one authorization check. `resolveAccess` reads who the caller is in a project; `can` decides every action from that alone. Unit tests cover the whole permission matrix.
- The existing pilot routes enforce D4 and D5: the operator and a company admin who is not a project member read no project content (NOT_FOUND), projects are created by company admins, PMs add engineers and viewers, only company admins add PMs, a company is created with its first admin, and a disabled account stops at once.
- Read routes: `GET /me`, `GET /projects/:id/overview`, `/collections/:key`, `/records/:id` and `/search?q=`, for a browser session or a device confined to its project. Collections are views of the one approved-spec lineage (D1); no second store exists.
- `apps/dashboard` replaces `apps/web`: sign-in, company and project picker, overview, the six collections, record pages with approval, relations and history, and a cmd+k palette. Hand-built to the approved sample; no component library.
- `scripts/dashboard/seed-demo.mjs`: a labelled fixture for checking it by hand.

### How it was checked

Automated, on the slice's last commit:

| Gate | Result |
|---|---|
| `corepack pnpm build` | pass |
| `corepack pnpm typecheck` | pass |
| `corepack pnpm lint` (oxlint, deny warnings) | pass |
| Unit: dashboard 9, runner 266, contracts 391, analysis 173, context 117, server 201, adapters 244, companion 44 | all pass |
| Integration (`corepack pnpm test:integration`, disposable PostgreSQL) | 370 / 370 |

New suites: `company-migration.integration.ts` (5), `company-access.test.ts` (15), `company-isolation.integration.ts` (10), `company-routes.integration.ts` (16), `apps/dashboard/test` (9).

In a browser, against `pilot-serve-cli.js` serving `apps/dashboard/dist` with the seed data (screenshots in [evidence/slice-1](evidence/slice-1)):

| Who | Observed |
|---|---|
| Signed out | Any URL shows sign-in ([01](evidence/slice-1/01-sign-in.png)); `/me` is 401. |
| PM | Picker lists North Labs' two projects ([02](evidence/slice-1/02-pick-pm.png)); overview shows revision 2, approved by the approver, and collection counts ([03](evidence/slice-1/03-overview-pm.png)); a collection ([04](evidence/slice-1/04-collection-requirements.png)); a record reads "Active revision 2, approved by Priya Shah on …" with history Added then Changed ([05](evidence/slice-1/05-record-req-email.png)); the reference document with its stored text ([06](evidence/slice-1/06-record-reference.png)); cmd+k search over approved records ([07](evidence/slice-1/07-palette-search.png)). An unknown project id shows "Nothing here". |
| Person in two companies | Each company lists only its own project ([08](evidence/slice-1/08-pick-two-companies.png)). Searching "Zanzibar" returns nothing in North's project and one record in South's. |
| Company admin, not a member | Both projects listed as "Not a member" and not openable ([09](evidence/slice-1/09-pick-admin-not-member.png)); the overview route answers 404. |
| Operator | No companies; told the operator account doesn't see company content ([10](evidence/slice-1/10-pick-operator.png)). |
| Viewer | Reads the overview (200). |
| Engineer, project with nothing approved, 390 px wide | "Not approved yet", approver "Not appointed", empty collections ([11](evidence/slice-1/11-phone-overview-unapproved.png)). |
| Everyone | Sign-out revokes the server session. No CSP violation in the console; every console error was an expected 401 or 404. |

### Tests whose asserted behaviour changed on purpose

- `pilot.integration.ts`: creating an organization now requires `firstAdminUserId` (D4); the publication authority reported for a PM is `pm`, not `admin`.
- `pilot-proposals.integration.ts`, `pilot-context-order.integration.ts`: fixtures now make the organization's creator a company admin.
- `collab-delivery.integration.ts` (A24): the fixture lead manages members as a company admin rather than as the operator (D4).
- `collab-spec.integration.ts`: a rejected proposal now records who rejected it, when and why (new constraint).
- `collab-authority.test.ts`: "nothing outside src/collab imports the approval module" became "only `readApprovedSpec` and `specProjectId` are imported outside src/collab". Proposing and approving stay unreachable until slice 2 changes the guard deliberately.
- `apps/web/test` (96 tests) was deleted with `apps/web` (D16).

### Open in slice 1, on purpose

- The overview has no "needs your attention", health or activity panels yet; they arrive with slice 5, when threads and rooms can feed them.
- Search covers approved records and reference documents; conversations join in slice 5.
- Viewer write-guards on older member routes (file upload, pilot proposal submit) are deferred to 5.2 and 6.2, where those routes are rewritten or retired.
- On a phone the full sidebar sits above the content; slice 6 handles usability.
- The Docker image was not rebuilt; the Dockerfile change is a build filter and a path.

### Human decisions this slice did not take

None. Approver rows in fixtures and the seed are inserted directly and labelled as fixtures; production appointment arrives in slice 4.

## Slice 2

### Detail, written before building

- `collab/spec.ts`
  - `approveSpecProposal(pool, principal, input, approval?)`: `approval` is `{ surface: "browser", sessionId }`, taken from the server-authenticated session and never from `input`; it is stored on the revision.
  - `authorizeLead` also requires the approver to be a PM or engineer (D3); a viewer who holds the slot is refused.
  - New `rejectSpecProposal(pool, principal, { pilotProjectId, proposalId, expectedProposalDigest, reason })`, in the same transaction style and lock order; the reason is 1-2000 characters.
  - `reviewSpecProposal` becomes readable by every project member, not only the approver and the submitter: the dashboard's review list needs it, and proposals are no more private than history.
- `company/documents.ts`: `anchorsOf(text)` follows the demo prepare rule (a line `[ANCHOR]`); `manifestFor(db, projectId, graph, baseRevision)` builds the prepared source manifest from stored documents, falling back to the base revision's manifest entry for an unchanged source.
- `company/drafts.ts` and routes:
  - `POST /projects/:id/drafts {title}` copies the active revision.
  - `GET /projects/:id/drafts` lists them; `GET .../drafts/:draftId` returns the draft with its diff and diagnostics.
  - `PATCH .../drafts/:draftId {title}` renames it.
  - `PUT .../drafts/:draftId/records/:recordId {node, edges}` replaces a record and its outgoing edges; `DELETE .../records/:recordId` retires it.
  - `PUT .../drafts/:draftId/documents {sourceId, path, content}` stores reference text by sha256.
  - `POST .../drafts/:draftId/submit` calls `proposeSpec`.
  - Only the author edits. Requirement and acceptance records need `draft.write.requirements`, the rest `draft.write.technical`. Every edit keeps the draft schema-valid.
- `company/review.ts` and routes:
  - `GET /projects/:id/proposals` and `GET .../proposals/:proposalId` return the review: diff, the records before and after, affected tasks, and the open-room sessions whose intents hold those tasks.
  - `POST .../approve {expectedProposalDigest, expectedRevision, password}` and `POST .../reject {expectedProposalDigest, reason, password}` are browser-only and rate limited per person. A wrong password is FORBIDDEN, not 401: the session is valid, and the client treats 401 as signed out.
  - `POST .../request-approval` (any contributor, device allowed) returns the digest and a dashboard link, and records an activity row.
  - Engine refusals map to `CONFLICT` with the engine code as the first detail.
- Dashboard: sidebar "Changes" group with Drafts and Review; the draft editor with a record form per kind and a reference-document editor; the review page with the diff, affected tasks and sessions, and approve/reject dialogs asking for the password.

### What was built, and where it differs from the detail above

- Built as detailed, with two changes. The document helpers (`anchorsOf`, `manifestFor`) live in `company/drafts.ts`, their only user. Spec proposals are served at `/projects/:id/spec/proposals`, because `/projects/:id/proposals` is the frozen pilot-knowledge wire contract.
- `spec.ts` also exports `diffForReview` and `emptyGraph`, so a draft shows the same diff its review will.
- The review page lets the approver reject an out-of-date proposal (it can never be approved, and rejecting closes it); approving is offered only while the proposal is current.
- `test/collab-authority.test.ts` now allows `src/company` to import `spec.ts`, and only `company/review.ts` to import a deciding function (mutation-checked both ways).

### How it was checked

| Gate | Result |
|---|---|
| `corepack pnpm build`, `typecheck`, `lint` | pass |
| Unit: dashboard 11, runner 266, contracts 391, analysis 173, context 117, server 201, adapters 244 | all pass |
| Integration (disposable PostgreSQL) | 392 / 392 |

New or changed suites: `collab-spec.integration.ts` (+4 tests, one widened), `company-drafts.integration.ts` (9), `company-review.integration.ts` (9), `collab-authority.test.ts` (guard rewritten), `apps/dashboard/test` (+2).

In a browser, against the seed data (screenshots in [evidence/slice-2](evidence/slice-2)):

| Who | Observed |
|---|---|
| Engineer | Created a draft from the Drafts page; requirement and acceptance rows have no edit buttons and those kinds are disabled in the record form ([12](evidence/slice-2/12-record-editor.png)); edited the contract and saw "1 change, nothing blocks approval" ([13](evidence/slice-2/13-draft-editor.png)); submitted and landed on the review, with the field diff, affected tasks and a Request approval button ([14](evidence/slice-2/14-review-engineer.png)); requesting approval named the approver. |
| Approver | A wrong password answered "The password is incorrect." and left the session signed in ([15](evidence/slice-2/15-approve-wrong-password.png)); the right one approved it as revision 3, which the overview then reported ([16](evidence/slice-2/16-approved.png)). |
| Approver, two proposals on one revision | After approving one, the other read "Out of date" with only Reject offered; rejecting it with a reason recorded who and why ([17](evidence/slice-2/17-review-list.png)). |

### Tests whose asserted behaviour changed on purpose

- `collab-spec.integration.ts`: review is readable by every project member (was approver and submitter only).
- `collab-authority.test.ts`: see above.

### Open in slice 2, on purpose

- A proposal submitted through `proposeSpec` commits before its draft row is marked; a crash in between leaves the draft open, and resubmitting makes a second proposal (a `ponytail:` note in `drafts.ts`).
- The draft editor starts a replaced document's text empty; the previous text is on the reference record page.
- Anchors in stored documents follow the demo rule only (a line that is exactly `[ANCHOR]`).

## Slice 3

### What exists

- Every company route a session needs accepts a device, which acts as its owner in its own project only; no device approves or rejects, even the approver's own (`company-device.integration.ts`).
- Delivery: the project bundle carries the active approved revision.
  - It includes records with no `role:` tag or tagged `role:<task role>`, the relations between them, and the reference documents listed with `cocurrent_record <id>`.
  - It is mandatory and refused with CONTEXT_TOO_LARGE rather than cut.
  - Pilot knowledge is delivered only while nothing is approved.
  - Inside a room, the room's approved task context carries the records, so the project bundle adds no approved text; the revision still enters the hash.
  - Outside a room, the session delivery vector carries the project's approved revision, so an approval moves the vector with the context.
- MCP tools `cocurrent_collections`, `cocurrent_search`, `cocurrent_record`, `cocurrent_draft`, `cocurrent_propose` and `cocurrent_request_approval`, plus the matching `cocurrent-pilot` commands (`context list|search|show`, `draft new|edit|retire|document`, `propose <draftId>`, `request-approval`). They call the same routes, render the same text, and include no approving tool.
- Pilot knowledge retirement:
  - `POST /projects/:id/drafts/from-knowledge` imports the current knowledge into a draft once, keeping provenance through a stored reference document with one anchor per node.
  - After that import, or once anything is approved, new knowledge and new or published pilot proposals answer CONFLICT `KNOWLEDGE_RETIRED`.

### How it was checked

| Gate | Result |
|---|---|
| `corepack pnpm build`, `typecheck`, `lint` | pass |
| Unit: dashboard 11, runner 266, contracts 391, analysis 173, context 117, server 207, adapters 244, companion 44 | all pass |
| Integration (disposable PostgreSQL) | 406 / 406 |

New suites: `company-device.integration.ts` (5), `company-delivery.test.ts` (6), `company-mcp.integration.ts` (5, the real built bridge and CLI over stdio and loopback HTTP), `company-knowledge.integration.ts` (4).

### Open in slice 3, on purpose

- `cocurrent_threads` and `cocurrent_share` (and the CLI share for teammate context) arrive with slice 5, where threads and sharing exist on the server.
- The knowledge import is a route only; no dashboard button or CLI command yet.
- A room session that has not declared a task sees no approved records in its delivery until it declares one; it can read any record with `cocurrent_record`.

### Environment note

The Mac restarted during this slice. Docker Desktop was started again to reach the disposable test database. The M8 tmux sessions, companions and fixture servers from before the restart are gone; this work did not stop them.

## Slice 4

### Detail, written before building

- Migration 0016 (membership removal that keeps history):
  - `pilot_memberships` becomes `pilot_membership_records` with `removed_at` and `removed_by`.
  - A simple updatable view named `pilot_memberships` shows current rows only. Every existing query then excludes removed members without change, and room, delivery and proposal history keep their foreign keys.
  - Re-adding a removed person restores their record.
- Build order: 4.3 before 4.1, because member removal clears the approver slot.
- `company/approver.ts` (Task 4.3):
  - `PUT /projects/:id/approver {userId | null}`, company admin in a browser; the target must be a current PM or engineer. Every change is recorded in `collab_lead_appointments`.
  - `GET /projects/:id/approver` returns the approver and the history.
  - `clearApprover(db, projectId, by)` is the only other writer, called when the holder leaves or becomes a viewer. `collab-authority.test.ts` names this module as the one writer of `collab_project_leads`.
- `company/members.ts` (Task 4.1):
  - Company members: list (members), add by username, change role and remove (admin; the last admin cannot be removed or demoted). Removal also removes the person's project memberships, team places and approver slots in that company.
  - Project members: `DELETE /projects/:id/members/:memberId` (PM for engineers and viewers, admin for PMs). A PM who becomes a viewer or leaves loses the approver slot.
  - `GET /companies/:id/projects` lists project names for a company member, so they can ask to join.
  - Access requests: request (a company member who is not in the project), list, approve with a task role, and decline (PM or admin).
- `company/teams.ts` (Task 4.2):
  - Tree read, create, rename, move and delete a team, move a person, and appoint or remove managers (admin).
  - Managers act only inside their subtree, cycles are refused, and teams grant nothing (D6).
- Settings (Task 4.4), each scope with a closed schema, a revision, history rows and optimistic `expectedRevision`:
  - Project: room and sharing policy. Company: `projectDefaults`, which new and unset projects inherit. Team: sharing default audience. User: theme.
  - The project policy feeds `can()`, and room joins in production follow it instead of `JOIN_POLICY_UNDECIDED` (HD-B; the collab-authority test changes on purpose).
- `company/operator.ts` (Task 4.5):
  - Per-company counts only, never content.
  - Actions: restore an admin, reset a password (which signs the user out), sign out everywhere, revoke devices, disable and enable.
  - Every action is recorded in `pilot_operator_actions`, which that company's admins can read.
- Dashboard (Task 4.6): People and teams (tree with drag and drop and a keyboard "Move to…"), project Members with requests and the approver, Settings at four levels, and the Operator console.

### What was built

Server (`apps/server/src/company/`):

- `approver.ts`: a company admin appoints, replaces or clears the approver in a browser. Every change, including a clearing caused by a membership change, is a row in `collab_lead_appointments`, returned newest first with the approver.
- `members.ts`, on migration 0016:
  - Company people: list, add by username, change role, remove. The last admin can be neither removed nor demoted.
  - Removing someone from the company ends their project memberships, team place, manager seats, pending requests and approver slots there, and keeps their history.
  - Project members: removal (a PM removes engineers and viewers, an admin removes anyone), re-adding restores the same record, and access requests (ask, list, approve with a work area, decline).
  - A company admin outside a project reads its member list, because D5 has them manage it; they still read no project content.
- `teams.ts`: the tree. Admins edit all of it; a manager edits inside their subtree and may bring in unassigned people. Cycles are refused, a team with sub-teams is not deleted, and teams grant nothing.
- `settings.ts` and `settings-routes.ts`: four scopes with closed schemas, a revision each, `expectedRevision` on every write and a before/after history. Project rules combine the project's own values over the company's `projectDefaults` over fixed defaults. Room joins in production follow the project's `rooms.join` (HD-B closed).
- `operator.ts`:
  - The console: counts and admins per company, and every account with its companies and disabled state.
  - Support actions: restore an admin (an existing member only), reset a password, sign out everywhere, revoke devices (and expire approved but unclaimed pairings), disable (which also signs out) and enable.
  - Acts that grant access re-check the operator's own password through `confirmPassword`, which the approval decision now shares.
  - Every act is recorded once per company the person belongs to, for that company's admins.

Dashboard (`apps/dashboard`):

- Routes: `/p/:id/members`, `/p/:id/settings`, `/company/:id/people`, `/company/:id/settings`, `/settings` (your settings) and `/operator`.
- A company admin who is not a member of a project opens only its Members and Settings. The picker offers "Manage" there.
- People and teams: the tree with drag and drop for people and teams, a "Move to…" button on every movable person and team that works by keyboard, moves announced in a live region, team editing (rename, sub-team, managers, sharing default, delete), and the company's people with role changes and removal. Move controls appear only for people who can use them.
- Members: people with role and work area, access requests, add from the company, edit and remove, and the approver with its history.
- Settings: the rules form for a project and for company defaults, which shows where each value comes from ("Set here", "Company default"). A save stores only what was already set at that level plus what changed. Each settings page lists its history. Company settings also show Cocurrent support actions to admins.
- Your settings: theme (system, light, dark). The styles now use tokens, with a dark palette applied by the setting or by the system.
- The operator console: companies, accounts, new company, new account, restore admin and the per-person actions.
- The picker adds "Ask to join" for company projects a member is not in, "New project" for admins, and links to People and teams.

### How it was checked

| Gate | Result |
|---|---|
| `corepack pnpm build`, `typecheck`, `lint` | pass |
| Unit: dashboard 12, runner 266, contracts 391, analysis 173, context 117, server 207, adapters 244, companion 44 | all pass |
| Integration (disposable PostgreSQL) | 432 / 432 |

New suites: `company-approver` (3), `company-members` (8), `company-teams` (5), `company-settings` (5), `company-operator` (5). Mutation-checked: removing the session revocation from `disable` fails "disabling someone mid-session".

Tests whose asserted behaviour changed on purpose:
- `collab-operations.integration.ts`: "the production join path stays closed" became "follows the project's room settings" (D9 closes HD-B).
- `company-isolation.integration.ts`: a company admin outside a project now reads its member list (D5). Every other content route stays NOT_FOUND to them.

In a browser, against the seed data, driven by a Playwright script with Chrome (screenshots in [evidence/slice-4](evidence/slice-4)). All 27 checks passed:

| Who | Observed |
|---|---|
| Company admin outside the projects | The picker offers Manage and New project. The sidebar shows only Members, Project settings and the company pages. Appointing Maya as approver shows her at once. Letting engineers open rooms marks the rule "Set here" and adds a history line. |
| Company admin, People and teams | Created Engineering and Payments. Dragging Maya's chip onto Engineering moved her. "Move to…" by keyboard put Victor in Payments, and the move was announced. |
| Operator | The console shows counts and admins, and no project names. Sign out everywhere confirms. Restore admin refuses a wrong operator password, then makes Sam an admin. |
| Company admin, afterwards | Company settings lists "made an admin: Sam Lee" and "signed out everywhere: Arjun Rao". |
| Viewer | Asked to join Mobile App; the row then reads "Asked to join". |
| Engineer | Members shows no Edit or Add, settings no Save, and People and teams no move controls. Choosing Dark applies the dark palette. |
| Company admin, Mobile App | The request appears; approving with work area "mobile" adds Victor as an engineer. |
| Phone width (390 px) | People and teams has no horizontal scroll. |
| Every session | Console errors are only the expected ones: 401 for `/me` before sign-in, and 403 for the wrong operator password. No CSP violation. |

Two defects were found in the browser and fixed before the checks above passed:
- The settings form and its history list were siblings keyed by the same bare revision number. React then left stale copies of the form after a save. They now have distinct keys.
- A member who manages no team was shown move buttons on unassigned people, which the server would refuse.

### Open in slice 4, on purpose

- The phone layout still stacks the whole sidebar above the page. Its usability is slice 6 work.
- Drag and drop has no touch support; "Move to…" is the path on phones and keyboards.
- `company.created` is recorded by `POST /organizations`. That route predates the dashboard and does not re-check the operator's password.

## Slice 5

### What was built

- Threads (`company/threads.ts`, D15):
  - PMs and engineers open threads and reply in a browser; viewers and sessions read.
  - A thread may be about a record, draft, proposal or room of the same project. The subject is checked when the thread opens and resolved again on every read.
  - Unread state follows browser reads only.
  - Project search finds threads and labels them as threads; delivered context never carries them.
  - Native: `cocurrent_threads` (read only) and `cocurrent-pilot threads`. MCP and CLI search keep conversation apart from the approved-context header.
- Teammate sharing (`company/sharing.ts`, migration 0017, D7):
  - PMs and engineers share notes, as `sharing.roles` allows, with the project or with their team. The team's default audience applies when none is given.
  - Shares are pilot notes: one store, one delivery path.
  - Delivery labels them "Shared by teammates, not approved context".
  - An engineer's share is optional in delivery: whole when it fits, otherwise named with where to read it and listed in `omittedOptionalItems`. It can never make another member's context refuse. PM and admin notes stay required, as M8 accepted.
  - `sharing.deliverToSessions = false` keeps notes and shared file excerpts out of delivery.
  - Team shares reach the team's subtree and the author, in delivery and in the legacy notes route alike.
  - Native: `cocurrent_share` and `cocurrent-pilot share note`.
- Rooms (`company/rooms.ts`, D8, D9):
  - A PM opens a room at the active approved revision, from the dashboard or from a session as `rooms.create` and `rooms.sessionsMayCreate` allow.
  - Every member reads a room: sessions with presence, claims and refused requests, plan steps, handoffs, and the verification view the engine computes.
  - A PM closes a room in the dashboard, only once nobody is active or paused, so closing never takes anyone's claims (forced release is still HD-C).
  - Native: `cocurrent_rooms` and `cocurrent-pilot rooms [new]`.
- Overview (`company/overview.ts`):
  - What needs the caller: decisions awaiting the approver, proposals in review, access requests for managers, and unread threads.
  - Open rooms with their checks. The health reads "all passing" only when every open room's current combined check passed; no rooms is "no rooms".
  - Recent activity, without delivery and credential bookkeeping.
- Dashboard: Rooms, Room, Threads, Thread and Shared pages, Discuss buttons on records, drafts, proposals and rooms, and the overview's Needs you, Rooms and checks and Recent activity sections.

### How it was checked

| Gate | Result |
|---|---|
| `corepack pnpm build`, `typecheck`, `lint` | pass |
| Unit: dashboard 13, contracts 391, analysis 173, context 117, server 207, adapters 244, companion 44; runner 266 on re-run | all pass |
| Integration (disposable PostgreSQL) | 454 / 454 |

New suites: `company-threads` (5), `company-sharing` (5), `company-rooms` (5), `company-overview` (4); `company-mcp` grew to 8. Mutation-checked:
- A session read marking threads read fails the unread test.
- Delivering engineers' shares as required context fails the bounded-share test.
- A health rule that passes anything short of failure fails the overview test.

One full unit run failed the runner's Docker-timed "a timer fires MANY times" test after 583 s. `apps/runner` is untouched by this branch, and a re-run passed 266/266.

Delivered text changed on purpose: the notes heading is now "## Shared by teammates, not approved context", and the per-note reason reads "shared with the project" instead of "published to the whole project". The shorter reason pays for the label: `collab-delivery` A63 (f) sits within about 30 characters of the connector budget. Checked three ways: the old heading passes, the label alone fails, and the label with the shorter reason passes.

In a browser, against the seed data (screenshots in [evidence/slice-5](evidence/slice-5)). All 17 checks passed:

| Who | Observed |
|---|---|
| PM | The overview says there are no open rooms, and never "all checks passed". Opening "Checkout flow" shows "Checks not set up". Discuss on the room starts a thread that links back to it. The overview then lists the room as needing attention, and the activity reads "opened a room" and "started a thread". |
| Engineer | The overview says one thread has new messages, and the list marks it unread. The reply appears. Sharing "Staging login" shows it addressed to everyone, labelled not approved context. |
| Viewer | Reads the share and the thread. Has no Share, New thread, reply box or Open a room. |
| PM | Closes the now-empty room. The overview shows no open rooms and "closed a room". |
| Phone width (390 px) | The thread page has no horizontal scroll. |
| Every session | The only console errors are the expected 401s for `/me` before sign-in. |

### Open in slice 5, on purpose

- Rooms open with no pins, and production has no room runner, so every room honestly reads "Checks not set up". A pins form comes when a runner is configured.
- Engineers share notes only. Sharing files stays with PMs through the frozen pilot file route.
- A share cannot be withdrawn yet.
- The thread list has no unread count in the sidebar; the overview shows it.

## Slice 6

### What was built

- Accessibility:
  - Dialogs give focus back to whatever opened them, whether they close or are removed.
  - Muted and label text meet 4.5:1 contrast on every surface, hover included, in both themes (light `#707070`, dark `#8c8c8c`; measured from the tokens).
  - On a phone the navigation folds behind a Menu button (`aria-expanded`) and closes after each move. On a desktop the sidebar scrolls when it outgrows the window.
- Isolation sweep (`company-isolation-sweep.integration.ts`) over every dashboard read path, for:
  - the operator
  - another company's admin
  - a company admin outside the project
  - a session paired to another project
  - a viewer and a viewer's session
- Pilot knowledge: the drafts list reports whether knowledge can still be moved into a draft, and the Drafts page offers "Move into a draft" to PMs and the approver.
- R04 in `docs/PRODUCT-RULES.md` and `docs/DECISIONS.md` are amended for D2, D3 and D9.

### How it was checked

| Gate | Result |
|---|---|
| `corepack pnpm build`, `typecheck`, `lint` | pass |
| Unit: dashboard 13, contracts 391, analysis 173, context 117, server 207, adapters 244, companion 44, runner 266 | all pass |
| Integration (disposable PostgreSQL) | 461 / 461 |
| `git diff --check` | clean |
| `python3 scripts/validate_pack.py` | fails with "Missing top-level guide website", exactly as at the branch base (`website/` has no guide there either); not touched here |

In a browser (screenshots in [evidence/slice-6](evidence/slice-6)). All 23 checks passed, and a second run was also clean:

- axe-core (WCAG 2.0/2.1 A and AA), no violations on 16 pages: sign-in, project picker, overview, requirements, drafts, review, threads, shared, rooms, members, project settings, your settings, people and teams, company settings, operator console, and threads at phone width.
- The same axe scan in the dark theme found no violations on seven pages: picker, overview, drafts, members, settings, threads and rooms.
- Keyboard checks:
  - Sign-in works with the keyboard alone; username has focus on arrival.
  - The first Tab is "Skip to content", and it moves focus to the page.
  - Focus is visible.
  - A dialog opened by keyboard takes focus, Escape closes it, and focus returns to "New draft".
  - ⌘K, typing "members" and Enter navigates.
- Reduced motion stops the loading pulse.
- Phone: the menu is folded, opens with `aria-expanded="true"`, and folds again after choosing Threads.
- Regression: the slice 4 walk (27 checks) and the slice 5 walk (17 checks) still pass against this build. Their screenshots in evidence/slice-4 and evidence/slice-5 were retaken by those runs, so they show the final look.

### Pilot readiness: what is proven and what is not

Proven here, by the tests and walks above:
- Every dashboard route is authorized server-side by one matrix (`access.ts`), and the isolation sweep answers NOT_FOUND to everyone outside a project on every read path.
- Approval is human-only, in the browser, with a password re-check, bound to digest and revision. No MCP tool, CLI command or device credential approves, rejects, or changes members, roles, the approver or settings.
- The dashboard, the MCP bridge and the CLI use the same routes and the one approved-specification engine; there is no second store of authoritative context.
- Shares and threads are never approved context. An engineer's share cannot make anyone's delivery refuse.

Not proven, and not claimed:
- **Not a secure public multi-tenant SaaS.** Nothing was deployed, and no hosting, TLS, backup, rate-limit or abuse review was done for public use. Deploying needs its own review and the owner's authorization.
- The new MCP tools ran through the real built bridge and CLI in tests. They have not run in a native Claude Code or Codex session; that needs an authorized native rehearsal.
- M8 items stay open exactly as before: the S2 rerun, A44 `/hooks`, S3, the human-approval half of S5, HD-C/E/U1-U3, and the review-32 policy questions.
- Rooms have no pins and production has no room runner, so every room reads "Checks not set up". Forced release (HD-C) is not built; closing a busy room is refused. *(2026-09-25: built; see "HD-C: releasing an absent participant".)*
- Engineers share notes, not files. Shares and threads cannot be withdrawn or deleted.
- An operator password reset or new account is not delivered to the person; the operator passes it on out of band.
- No load or concurrency testing beyond the engine's existing races; thread and share posting have no rate limit.
- The independent review (below) found no critical issue; its minor findings are deferred, listed in RULINGS.md.

### Final review

This was a self-review: no reviewer subagent, because additional agents were ruled out for this work. It covered, in passes: authorization on every company route (each one found calling the permission matrix, the company caller or the operator check), origin checks on every mutation, unique constraints the new routes can hit, the new audience variant's consumers, and raw HTML in the UI (none).

One defect was found and fixed. A room's verification-scope row took the room title as its name, and `projects.name` is unique across the whole server. A second room with the same title anywhere, even in another company, failed with a 500 that also revealed another tenant had used the title. The row is now named by the room's own id. Test "room titles are free text" went from RED (500) to GREEN; full integration 462/462.

Deferred minors are listed in the ledger (`.superpowers/sdd/PLAN/progress.md`, lines starting "Final: minor").

### Independent review (2026-09-24)

The owner authorized an independent review. Four fresh reviewers ran on the most capable model, read-only, with no briefing on the author's conclusions:
- A: server security.
- B: engine integration and delivery.
- C: the dashboard UI.
- D: `ba1b65e`, `5728740` and the record in `3cefa7f`.

None found a critical issue. D found nothing important in PR #7; its minor findings went to the owner and #7 was not changed.

Eight important findings in this branch were fixed, each by a test in `company-review-fixes.integration.ts` (or the dashboard's `use-api.test.ts`) that failed first:

| Finding | Fix |
|---|---|
| A removed or disabled member's live room session kept the room from ever closing | Only people who can still act keep a room open. Their sessions read "No longer in the project". Their claims stay until the room closes: releasing them is HD-C. |
| Demoting the approver to viewer cleared the slot outside the demotion's transaction | Both run in one transaction, in the approver lock order |
| A company removal raced additions to a project | `addMembership` holds the company row shared, and removal locks it before reading memberships |
| Settings and team changes altered delivered content without moving the context revision (sessions saw a reset) | Project and company settings, and team moves, re-parents and deletes, move the revision of the affected projects |
| `/context/current` built a different bundle from the in-room delivery | It builds with `inRoom` exactly as delivery does |
| Viewers could still submit pilot proposals and upload files | Both legacy routes refuse viewers |
| A room opened during an approval stayed one revision behind | Opening a room takes the approval's lead lock and reads the revision in the same transaction |
| Reloading data unmounted open dialogs and dropped focus | A reload of the same path keeps its last answer. A dialog whose opener is gone returns focus to the page. |

Three of these were mutation-checked after their tests changed: the room lock, the team-move bump and the upload guard.

After the fixes: build, typecheck and lint pass; integration 470/470; unit dashboard 16, contracts 391, analysis 173, context 117, server 207, adapters 244, companion 44 and runner 266, all pass. The browser walks pass with 28, 17 and 23 checks; the slice 4 walk gained a check that the team dialog stays open after adding a sub-team.

## HD-C: releasing an absent participant (2026-09-25)

The owner took the recommended decision on HD-C (docs/mcp-collaboration/STATE.md, "Owner decisions (2026-09-24)"). The same pass brought in PR #7's other decisions: the U1-U3 rules and the `HEAD` / `.env*` transport policy. Built on `codex/company-dashboard-hdc`, then folded into `codex/company-dashboard`.

**What was built.**
- A new matrix cell, `room.release`: a PM in a browser session, and nobody else. It does not follow the `rooms.close` setting (rulings, "HD-C").
- The route `POST /projects/:id/rooms/:roomId/participants/:pt/release` takes a reason of 1-500 characters. Under the room lock it refuses, in this order:
  - a closed room (`ROOM_CLOSED`);
  - an unknown participant (NOT_FOUND);
  - a participant that is no longer active or paused (`PARTICIPANT_NOT_WORKING`);
  - one whose companion is still being seen (`PARTICIPANT_PRESENT`), judged by the room view's own presence rule;
  - claims held by an open handoff offer (`CLAIMS_OFFERED`).
- If none of those applies, it releases the live claims (`release_reason = 'released_by_pm'`). It then ends the participation through `endParticipation`, which is now shared with `project.leave`: the latest admitted snapshot is retained, and the participant is `left`.
- It writes `participant.left` and `claim.released` events and a `room.participant_released` activity row, which the overview shows.
- The Room page shows Release on each active or paused session that is not being seen. A dialog asks for the reason. Closing a busy room still refuses and now mentions release.

**How it was checked.**
- `company-access.test.ts` (3 cells) and `company-room-release.integration.ts` (2 scenarios) were written first and watched fail: `room.release` was not an action, and the route answered 404.
- The browser walk then caught one gap the tests had not covered: the overview did not list the new activity. A new assertion was watched fail on it (`['room.opened']`) before `overview.ts` changed.
- Browser walk, 13/13 (evidence in `evidence/hd-c/`):
  - an engineer sees no Release action;
  - light and dark, the PM sees the absent engineer's row with its claim and a Release action;
  - the dialog opens from the keyboard with focus on the reason, passes axe (WCAG 2.1 AA) and gives focus back on Escape;
  - after a release the row reads "Left, not seen, claims nothing";
  - the overview names the release.

**Gates (2026-09-25):** build, typecheck and lint pass; server unit 210, dashboard 16, contracts 391, analysis 173, context 117, adapters 252, companion 44, runner 266; integration 472/472 (disposable DB `cc_hdc_gates2_20260925`); Docker e2e 29/29, which covers `project.leave` through the shared `endParticipation` in real processes.

## Found by M8 rehearsal 3 (2026-09-29)

- **An approved proposal's review read "stale, can't be approved".** After the coordinator approved the rehearsal's proposal through this page (on the owner's instruction), the page showed "Approved as revision 2" next to "A newer revision (2) was approved after this was proposed". The detail route overwrote the list's pending-only `stale` with the engine's raw flag. Fixed by dropping the override; `company-review.integration.ts` now requires the winning proposal to read `approved`, not stale, and was seen failing first.
- The companion event-page defect the same rehearsal found (approval events broke the Event id pattern) was fixed on PR #7 and is merged here.

## Review 34: independent review of HD-C and the stale fix (2026-09-30)

One fresh reviewer read `5d7ea52`, `7cccf3a` and their docs. **No critical finding.** One important finding and the cheap minors are fixed; each new test was seen failing (or, for existing guards, the guard's mutation was seen caught):
- **An offer whose target was released could never be decided** (important). Its offered claims blocked the offerer from pausing or leaving, and blocked a PM's release (`CLAIMS_OFFERED`). `endParticipation` now declines, in the same transaction, every open participant-targeted offer whose named targets have all ended, with `handoff.declined`; the offerer's claims come back live. This applies to the target's own leave too. Test: "review 34" in `collab-handoff.integration.ts`: red (`offered`, not `declined`), then green.
- **The room scoping of the participant and the origin check had no test**; the reviewer's mutations survived. Both are covered now: another room's participant gets 404, and another origin gets 403. The same two mutations were rerun and each was caught.
- The release now pokes verification as a leave does. This is untested (no route test wires a verification runtime), and so is the Release buttons' new `aria-label`.
- The walk's printed results and script are now retained in `evidence/hd-c/` (`walk-results.txt`, `walk.mjs`, home paths redacted).

Deferred, as minors in RULINGS: the missing grace period for a session with no heartbeat yet; a heartbeat racing a release; the reason written after the room-lock commit; the untested retained-snapshot and real-offer release paths.

**Gates after review 34, with PR #7's `990d3dc` merged (2026-09-30):** build, typecheck and lint pass; contracts 391, analysis 173, context 117, server 210, adapters 252, companion 44, dashboard 16; integration 473/473 (`cc_r34h_gates`); Docker e2e 29/29 (`cc_r34h_e2e`). The runner suite was not rerun on this branch; its code is unchanged since `3cefa7f` (see PR #7's STATE, review 34, for its load-related timing failures).
