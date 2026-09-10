# Pilot demo platform API contract (`/pilot/v1`)

**Status: FROZEN for this release.** Route names, field names, error codes, role
semantics and selection semantics below do not change without a message to
Aditya 1. TypeScript source of truth: `packages/contracts/src/pilot.ts`,
exported from `@cocurrent/contracts`. Import the types; do not restate them.

Owner: Aditya 1 (server, migrations, context selection, shared contracts).
Consumers: Aditya 2 (`apps/web`, plain ES modules, no build step),
Aditya 3 (local connector / Claude plugin).

## 0. Scope and non-goals

Added, not replaced. `/demo/context`, `/demo/status` and `/demo/events` keep
their exact current behaviour and their existing single local bearer token. The
existing `/v1/*` boundary keeps answering `CAPABILITY_MISSING`. `/pilot/v1` is a
new, separately authenticated surface on the same loopback listener.

Not in this release: email, OAuth, password recovery, SSO, file deletion,
pagination beyond `activity`, websockets.

A pilot knowledge graph is **not** the approved verification graph. Publishing
pilot knowledge never approves, replaces or advances a verification
specification, profile or spec revision.

## 1. Envelope

Success:

```json
{ "ok": true, "data": { } }
```

Failure:

```json
{ "ok": false, "error": { "code": "FORBIDDEN", "message": "…", "requestId": "…" } }
```

`error.details` is an optional array of short strings. Errors never contain a
stack trace, a credential, a session or device token, or a filesystem path.

| code | HTTP | meaning |
|---|---|---|
| `INVALID_INPUT` | 400 | body/query failed validation; `details` names the fields |
| `UNAUTHENTICATED` | 401 | no valid browser session or device credential |
| `FORBIDDEN` | 403 | authenticated, not authorised for this project/action |
| `NOT_FOUND` | 404 | no such route, or no such resource **visible to this caller** |
| `CONFLICT` | 409 | duplicate name/username, pairing already claimed or expired |
| `RATE_LIMITED` | 429 | login or pairing-approval throttle |
| `PAYLOAD_TOO_LARGE` | 413 | upload over 256 KiB, or body over the server limit |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | file `Content-Type` outside the allow list |
| `CONTEXT_TOO_LARGE` | 422 | mandatory knowledge cannot fit the render budget |
| `INTERNAL` | 500 | unexpected server fault |

Cross-project reads answer `NOT_FOUND`, not `FORBIDDEN`, so a non-member cannot
probe which project ids exist. Wrong-audience reads inside a project the caller
belongs to answer `NOT_FOUND` for the same reason.

## 2. Authority model

Two independent axes. Neither is ever read from the request body.

* **Global**: `user.isProductAdmin`. Product Admin creates users,
  organizations, projects and memberships, assigns PM authority, and may
  inspect every demo project.
* **Per project**: a `ProjectMembership` with `authority` of `"pm"` or
  `"member"`, plus one `taskRole` string (`"backend"`, `"frontend"`,
  `"reviewer"`, … — free-form, normalised to trimmed lowercase).

| action | Admin | PM | member |
|---|---|---|---|
| create user / org / project / membership | yes | no | no |
| set membership `authority` | yes | **no** | no |
| set membership `taskRole` (own project) | yes | yes | no |
| import knowledge, publish notes, share files | yes | yes | no |
| read authorized project content | yes | yes | yes |
| inspect own context | yes | yes | yes |
| inspect another member's context | yes (any project) | yes (own project) | no |
| revoke a device | yes | own project | own devices only |

A PM sending `authority` in `PATCH .../members/:memberId` gets `FORBIDDEN`,
including `"member"` — PM does not manage the authority axis at all.

Every request re-resolves identity and membership server-side. Nothing in a
request body or header contributes to the answer except the credential itself.

## 3. Authentication

### 3.1 Browser sessions

`POST /pilot/v1/auth/login` — body `{ "username", "password" }`.

* Passwords are stored as `scrypt` with a unique 16-byte salt and encoded
  parameters (`scrypt$N=16384,r=8,p=1$<salt-b64>$<hash-b64>`), compared with
  `timingSafeEqual`. No plaintext, anywhere, ever — not in source, logs,
  responses or reports.
* On success the server mints an opaque 32-byte random token, stores only its
  SHA-256 verifier, and sets:
  `Set-Cookie: cocurrent_pilot_session=<token>; HttpOnly; SameSite=Lax; Path=/`
  plus `Secure` when the request arrived over HTTPS or
  `COCURRENT_PILOT_SECURE_COOKIES=1`. Loopback HTTP through the demo tunnel is
  explicitly supported: `Secure` is omitted there, by design, and nowhere else.
* Response data is `PilotSessionInfo` — user, memberships, expiry.
* Throttle: per `(username, client address)`, 5 failures in 15 minutes locks
  further attempts for 15 minutes with `RATE_LIMITED`. A successful login
  clears the counter. The failure message is identical for unknown user and
  wrong password.

`POST /pilot/v1/auth/logout` — invalidates the session server-side (the
verifier row is marked revoked, not merely un-cookied) and clears the cookie.
Data: `{ "loggedOut": true }`.

`GET /pilot/v1/auth/me` — `PilotSessionInfo`, or 401.

**CSRF.** Every browser-authenticated mutating request (`POST`, `PATCH`) must
carry an `Origin` header matching an allowed origin (the service's own origin,
plus anything in `COCURRENT_PILOT_ALLOWED_ORIGINS`). A mismatched or absent
`Origin` on a cookie-authenticated mutation is `FORBIDDEN`. `fetch` from the
dashboard sends `Origin` automatically; use `credentials: "same-origin"`.
Device-credential requests are exempt (they carry no cookie).

### 3.2 Device credentials

Sent as `Authorization: Bearer <credential>`. A device credential is a 32-byte
opaque random string; the server stores only its SHA-256 verifier and resolves
user, device and project from the matching row. Session cookies and device
credentials are separate systems — a cookie never authenticates
`/pilot/v1/context/current`, and a device credential never authenticates an
administration route.

A revoked device fails its **next** request with `UNAUTHENTICATED`.

## 4. Device pairing

```
POST /pilot/v1/device-pairings          (connector, unauthenticated)
GET  /pilot/v1/device-pairings/:id      (connector, poll secret header)
POST /pilot/v1/device-pairings/preview  (browser session)
POST /pilot/v1/device-pairings/approve  (browser session)
GET  /pilot/v1/devices                  (browser session)
POST /pilot/v1/devices/:id/revoke       (browser session)
```

1. The connector posts `{ "deviceName", "projectId" }` and receives
   `PilotDevicePairingCreated`: `pairingId`, a short human `userCode`
   (8 characters from an unambiguous alphabet, shown as `XXXX-XXXX`), a
   high-entropy `pollSecret`, `expiresAt` (10 minutes), and
   `verificationPath` (`/devices/pair`). **The `pollSecret` stays in the
   connector's private storage; it is never printed, never written where a
   model can read it, and never shown in the dashboard.**
2. The connector polls `GET /pilot/v1/device-pairings/:id` with header
   `x-cocurrent-pairing-secret: <pollSecret>`. Response is
   `PilotDevicePairingStatus`.
3. The dashboard first posts `{ "userCode": "XXXX-XXXX" }` to
   `/device-pairings/preview` and shows `deviceName`, `projectName` and
   `organizationName` from the returned `PilotDevicePairingPreview`, so the
   user sees what they are about to authorise. Then, on confirmation, it posts
   the same body to `/device-pairings/approve`. Details in §4.1.
4. The **first** poll after approval returns `state: "claimed"` with
   `deviceId` and a `deviceCredential`. Every later poll returns
   `state: "claimed"` with `deviceCredential: null`. The credential is issued
   exactly once and only its verifier is stored.
5. An expired pairing is `state: "expired"`; approving or claiming it is
   `CONFLICT`. A pairing already approved cannot be approved again
   (`CONFLICT`). A `pollSecret` that does not match is `UNAUTHENTICATED`, and
   an unknown `pairingId` is `NOT_FOUND` regardless of the secret.

### 4.1 Preview and approve

Both routes take the same body — `{ "userCode": "XXXX-XXXX" }` — and are
authenticated by the browser session cookie plus the §3.1 `Origin` check. Both
are `POST` so the code never lands in a URL, a proxy log or browser history.

**The connector's `pollSecret` is never sent to, accepted by, or useful at
either route.** It exists only so the connector can prove it is the process
that requested the pairing. A browser user approves with the short human code
alone. A request carrying a `pollSecret` field is `INVALID_INPUT`.

```
POST /pilot/v1/device-pairings/preview   → PilotDevicePairingPreview
POST /pilot/v1/device-pairings/approve   → PilotDevicePairingApproved
```

Preview is read-only: it records no audit event, changes no state, and cannot
approve anything.

Authorisation, identical for both:

* The caller must be a **member of the pairing's project** (any authority) or a
  Product Admin. A non-member gets `NOT_FOUND`, never `FORBIDDEN` — a
  non-member must not be able to learn that a code exists.
* An unknown, malformed or expired code is `NOT_FOUND`, with one exception: a
  code that exists and has expired answers `NOT_FOUND` on preview and
  `CONFLICT` on approve, because by then the caller has already been shown it.
* Approving a pairing that is already `approved` or `claimed` is `CONFLICT`. A
  pairing cannot be approved twice.

Throttling, per browser session and per client address: **10 code submissions
per 5 minutes across preview and approve combined**, then `RATE_LIMITED`. The
counter is shared so preview cannot be used to brute-force a code that approve
would have refused. Codes are 8 characters from a 32-symbol unambiguous
alphabet and expire in 10 minutes.

`PilotDevicePairingApproved` carries `pairingId`, `userCode`, `deviceName`,
`projectId`, `projectName`, `state`, `approvedAt`, `approvedByUsername`, and
`deviceCredential: null` — a constant reminder that **no credential is ever
returned to the browser**. The credential is issued to the connector on its
next poll, once, against the `pollSecret`.

`GET /pilot/v1/devices` lists the caller's own devices; a PM or Admin sees all
devices in projects they may administer. `POST /pilot/v1/devices/:id/revoke`
sets `revokedAt`.

## 5. Administration routes

```
GET  /pilot/v1/users                 Admin. → PilotUser[]
POST /pilot/v1/users                 Admin. PilotCreateUserRequest → PilotUser
GET  /pilot/v1/organizations         Admin all; others their own orgs.
POST /pilot/v1/organizations         Admin. { name } → PilotOrganization
GET  /pilot/v1/projects              Projects the caller may see.
POST /pilot/v1/projects              Admin. { organizationId, name } → PilotProject
GET  /pilot/v1/projects/:projectId/members             member+ → PilotMember[]
POST /pilot/v1/projects/:projectId/members             Admin. → PilotMember
PATCH /pilot/v1/projects/:projectId/members/:memberId  Admin any field; PM taskRole only.
```

`username` is unique case-insensitively; a duplicate is `CONFLICT`. Passwords
must be 12–256 characters. Organization and project names are unique
case-insensitively within their scope.

## 6. Project read routes

```
GET /pilot/v1/projects/:projectId/hierarchy   → PilotHierarchy
GET /pilot/v1/projects/:projectId/knowledge   → PilotKnowledgeView
POST /pilot/v1/projects/:projectId/knowledge/import  PM/Admin → PilotKnowledgeImportResult
```

`hierarchy` returns organization, project, PMs, members and the distinct task
roles in use. `knowledge` returns the current revision's nodes filtered to what
the caller may see, the edges whose endpoints both survive that filter, and the
revision history.

### 6.1 Import format

```json
{
  "schemaVersion": "1",
  "title": "…",
  "nodes": [
    { "id": "…", "kind": "requirement|component|contract|task|decision|document",
      "title": "…", "body": "…", "roleKeys": [], "sourceRefs": [] }
  ],
  "edges": [ { "id": "…", "source": "…", "target": "…", "type": "…" } ]
}
```

Validation, all of which rejects the **entire** import atomically with
`INVALID_INPUT` and a per-problem `details` entry:

* `schemaVersion` must be exactly `"1"`.
* Every node `id` and edge `id` is a non-empty string, unique within its array.
* Every `kind` is one of the six listed values.
* Every edge `source` and `target` names a node in the same document.
* Bounds (`PILOT_KNOWLEDGE_LIMITS`): ≤500 nodes, ≤1500 edges, ≤1 MiB document,
  node id ≤128 chars, title ≤200, body ≤8000, ≤16 `roleKeys`, ≤16 `sourceRefs`.
* `roleKeys` and `sourceRefs` are arrays of non-empty strings. Empty
  `roleKeys` means **project-wide**; non-empty means visible only to members
  whose `taskRole` is in that list.

Revisions are immutable: an import inserts a new revision row and never
rewrites an earlier one. A successful import advances the project's
`contextRevision`. Imported text is **data**: it is stored, filtered and
rendered, and is never interpreted as instructions or executed.

A labelled synthetic example lives at
`docs/demo-platform/examples/knowledge-import.example.json`.

## 7. Notes and files

```
GET  /pilot/v1/projects/:projectId/notes            → PilotNote[] (visible only)
POST /pilot/v1/projects/:projectId/notes            PM/Admin → PilotNote
GET  /pilot/v1/projects/:projectId/files            → PilotFile[] (visible only)
POST /pilot/v1/projects/:projectId/files            member+ → PilotFile
GET  /pilot/v1/projects/:projectId/files/:fileId    → PilotFile
GET  /pilot/v1/projects/:projectId/files/:fileId/download  → raw bytes
POST /pilot/v1/projects/:projectId/files/:fileId/share     PM/Admin → PilotFile
```

Audience, for both notes and files:

```json
{ "kind": "project" }
{ "kind": "roles", "roleKeys": ["backend"] }
```

### 7.1 Upload request format (for Aditya 2)

Raw bytes, not multipart:

```
POST /pilot/v1/projects/<projectId>/files
Content-Type: text/plain | text/markdown | application/json
x-cocurrent-filename: notes.md
Origin: <dashboard origin>
<body = the file bytes, ≤ 262144>
```

```ts
await fetch(`/pilot/v1/projects/${projectId}/files`, {
  method: "POST",
  credentials: "same-origin",
  headers: { "content-type": file.type || "text/plain", "x-cocurrent-filename": file.name },
  body: await file.arrayBuffer(),
});
```

Rules:

* Media type must be one of `text/plain`, `text/markdown`, `application/json`
  (parameters such as `; charset=utf-8` are allowed and ignored). Anything else
  is `UNSUPPORTED_MEDIA_TYPE`.
* ≤ 262144 bytes, else `PAYLOAD_TOO_LARGE`.
* Body must be valid UTF-8 and must contain no NUL or other C0 control byte
  besides tab, LF and CR, else `INVALID_INPUT`. `application/json` must also
  parse.
* `x-cocurrent-filename` is required, ≤120 characters, and is stored as
  metadata only. Path separators, `..` and control characters are rejected.
  The bytes are written under a private server-generated storage name in the
  runtime directory — never under a source worktree, and never at a
  caller-influenced path.
* `sha256` is computed over the actual stored bytes.
* An upload starts `visibility: "private"` — readable only by its uploader and
  by a Product Admin, and **never included in any context bundle**, not even
  the uploader's own. Sharing is the separate `POST .../share` mutation and is
  what makes a file eligible for audience-filtered context inclusion.
* **A PM does not automatically gain access to another member's private
  upload.** A file must already be visible to the caller before they can share
  it; otherwise `NOT_FOUND`. In practice this means a PM or Admin may share
  their own upload, and an Admin may share anyone's; a PM cannot reach into a
  member's private file. There is no private-file bypass, convenient or
  otherwise.
* `POST .../share` is PM/Admin only. The sharing actor is recorded separately
  from the uploader: `sharedByUserId`, `sharedByUsername` and
  `sharedByAuthority`. A member may upload a file that a PM later publishes, so
  these are two different actors, and the bundle attributes the publication to
  the **sharer**, not the uploader.
* Uploads never overwrite. A second upload of the same filename is a new file
  with a new id.
* Download and context inclusion enforce the file's **current** audience at
  request time, not the audience at upload time.

### 7.2 Effects

Publishing a note, and sharing a file, advance the project's `contextRevision`.
A private upload does not, and this is now exact rather than nearly-true: a
private file is in **nobody's** bundle, including its uploader's, so nothing
about a context bundle can change when one is created. Every mutation writes
an activity event recording who, what and which subject — never a document
body, note text, file content or secret.

## 8. Context

One deterministic builder serves both routes. For the same member and the same
project state, the preview and the device delivery produce the same items, the
same `renderedContext` and the same `bundleHash`.

```
GET /pilot/v1/projects/:projectId/context-preview?memberId=<memberId>
      browser session. Self always; PM within own project; Admin anywhere.
      → PilotContextPreview
GET /pilot/v1/context/current?knownBundleHash=<hash>
      device credential. → PilotCurrentContext
```

### 8.1 Selection semantics

Resolved fresh on every fetch, from the database, for the device's user:
membership, project, current `taskRole`.

1. **Knowledge** — from the project's current revision: every node with empty
   `roleKeys` (reason `project_wide`), plus every node whose `roleKeys`
   contains the member's `taskRole` (reason `role_match`).
2. **Relationships** — every edge of that revision whose `source` **and**
   `target` are both in the selected node set (reason
   `relationship_endpoints_included`). An edge to an excluded node is dropped
   silently; it is not a dangling reference in the bundle.
3. **Notes** — audience `project`, or audience `roles` containing the member's
   `taskRole`.
4. **File excerpts** — **shared** files whose current audience matches,
   included as the first `PILOT_FILE_LIMITS.contextExcerptChars` characters.
   Private uploads are excluded unconditionally, including the caller's own:
   only an explicit PM/Admin share makes a file eligible. The excerpt's
   `authority` is the **sharing** actor's `sharedByAuthority`, not the
   uploader's.

Ordering is deterministic: knowledge by `(kind, id)`, relationships by `id`,
notes by `(createdAt, id)`, files by `(filename, id)`.

Every item carries `authority` (`"admin"` or `"pm"` — the publishing actor's
authority recorded at publication time; for a file excerpt that is the actor
who **shared** it) and `sourceRef` (`knowledge:rev:<n>#<nodeId>`,
`edge:rev:<n>#<edgeId>`, `note:<id>`, `file:<id>`).

No embeddings. No model call. No ranking heuristic.

### 8.2 Render budget

`renderedContext` is a labelled plain-text document, sectioned by authority and
source, and is capped at 8000 characters.

* Knowledge, relationships and notes are **mandatory**. They are never silently
  truncated.
* File excerpts are **optional**: they may be shortened (with an explicit
  `[excerpt shortened — retrieve file <fileId>]` marker) or omitted entirely.
  Anything shortened or omitted appears in `omittedOptionalItems` with an
  authorized `fileId` for retrieval, and `truncated: true` on any item whose
  body was cut.
* If the mandatory sections alone exceed 8000 characters the request fails with
  `CONTEXT_TOO_LARGE` and `details` naming the character count and the largest
  contributing nodes. Nothing partial is delivered.

### 8.3 Hashing and `unchanged`

`bundleHash` is SHA-256 over a canonical JSON of the bundle's identity and
content: `projectId`, `memberId`, `taskRole`, `contextRevision`, each item's
`{id, kind, sourceRef, authority, inclusionReason, body}` in order, and the
omitted list. It does **not** include the fetch timestamp, so two fetches of an
unchanged project produce the identical hash.

`GET /pilot/v1/context/current?knownBundleHash=<h>` with a matching `h` returns
`{ "unchanged": true, "receipt": {...}, "bundle": null }`. A mismatch or an
absent parameter returns `unchanged: false` with the full bundle. Each delivery
writes a `context.delivered` activity event; a preview writes
`context.inspected`.

## 8bis. Session activity

Agreed with Aditya 3. Types: `PilotSessionEventRequest`,
`PilotSessionActivity`, `PilotSessionActivityPage`.

```
POST /pilot/v1/sessions/events                  device credential
GET  /pilot/v1/projects/:projectId/sessions     browser session, member+
```

### 8bis.1 Identity is never client-supplied

A session is bound to the authenticated **device**, and through it to exactly
one user, one membership and one project. The write body contains no `userId`,
`memberId`, `projectId` or role, and the server would reject them as unknown
properties if it did. A member therefore cannot post activity as another member,
and a device cannot post into a project it was not paired to. The read route is
project-scoped and requires membership; a non-member gets `NOT_FOUND`.

### 8bis.2 Write

```json
{ "sessionKey": "…", "event": "context.prepared",
  "observedAt": "2026-09-07T15:04:05.000Z",
  "bundleHash": "…", "client": "claude-code" }
```

* `event` is one of `session.started`, `context.prepared`, `session.active`,
  `session.ended`.
* `sessionKey` is opaque, connector-generated, ≤128 chars, unique per device.
* `bundleHash` is **required** on `context.prepared` and **rejected** on every
  other event. `contextRevision` is an optional echo and must match the
  server's record if sent.
* `observedAt` is the client's clock. It is recorded for display and is never
  treated as evidence. The response returns `receivedAt`, the server clock,
  which is the only authoritative timestamp.
* Any property outside this list is `INVALID_INPUT`. There is deliberately no
  free-text field: prompts, transcripts, assistant responses, file content and
  secrets have nowhere to go and must never be sent.
* Throttle: 60 events per device per minute, then `RATE_LIMITED`.

Errors on this route: `UNAUTHENTICATED` (no or revoked device credential),
`INVALID_INPUT` (bad event name, unknown property, missing or unrecognised
`bundleHash`, `bundleHash` on the wrong event, mismatched `contextRevision`
echo), `RATE_LIMITED`, `INTERNAL`. There is no `FORBIDDEN`: a device's project
is fixed at pairing, so there is no other project it could be refused from.

**The prepared role is taken from the server's own delivery record.** When
`GET /pilot/v1/context/current` issues a bundle, the server stores
`(deviceId, bundleHash) → (taskRole, contextRevision, issuedAt)`. A
`context.prepared` event is resolved against that record, so:

* the connector never reports a role and therefore cannot spoof one;
* an unrecognised `bundleHash` is `INVALID_INPUT` — a session cannot claim a
  preparation the server never issued;
* `preparedTaskRole` is **frozen at issue time**. If the member's role changes
  afterwards, the row still shows the role the bundle was actually built for,
  and `contextStale` becomes true. The current role is never substituted into
  the prepared fields.

`context.prepared` records that the **connector reports having prepared and
injected** that bundle. It is not evidence that Claude read it, understood it or
followed it, and no view may present it as such.

`session.started`, `context.prepared` and `session.ended` also write an audit
event (`session.started`, `session.context_prepared`, `session.ended`).
`session.active` updates the session row only — a 5-second heartbeat must not
flood the activity log.

### 8bis.3 Read

`GET /pilot/v1/projects/:projectId/sessions` returns every session of that
project the caller may see: own sessions for a member, all sessions for a PM in
their own project or an Admin anywhere. Dashboard polling every 5 seconds is
sufficient; there is no websocket in this release.

Each row keeps three facts apart and never collapses them:

| group | fields | meaning |
|---|---|---|
| current | `currentTaskRole`, `currentContextRevision`, `currentBundleHash` | what this member's authorized context **is now** |
| prepared | `preparedTaskRole`, `preparedContextRevision`, `preparedBundleHash`, `preparedAt` | what the server issued for **that session**, frozen at issue time and never rewritten by a later role change |
| derived | `contextStale` | `preparedBundleHash !== currentBundleHash`; null if nothing was ever prepared |

Staleness is decided by the **hash**, not the revision number: a task-role
change alters a member's bundle without moving the project's `contextRevision`,
so comparing revisions alone would report a stale session as current.

### 8bis.4 Recent activity, not process state

The field is `recentActivity` and it answers exactly one question: how long ago
did the server last receive an event for this session?

| value | meaning |
|---|---|
| `recent` | an event was received within 30 s |
| `earlier` | within 5 minutes |
| `none` | longer ago than that |
| `ended` | an explicit `session.ended` event was received |

This is **not** a process state. `recent` does not mean a Claude process is
online. `earlier` does not mean it is idle. `none` does not mean it exited — a
paused laptop, a dropped tunnel, a killed connector and a finished session are
indistinguishable from the server's side. Missing events mean unknown or stale
information, never proof of exit.

Label these in the UI as observed activity ("last event 4 minutes ago"), not as
agent status ("idle", "offline"). Only `ended` is a statement about the session
itself, and only because the connector said so explicitly.

### 8bis.5 Separation from verification state

Session activity is observed dashboard telemetry. It does not approve anything,
does not advance a `contextRevision`, and does not touch the approved
verification specification, profile or spec revision. Published project
knowledge and approved verification state stay in separate tables and separate
contracts throughout.

## 9. Audit

```
GET /pilot/v1/projects/:projectId/activity?limit=50&before=<iso>
```

Member and above, scoped to the project. Returns `PilotActivityPage`. Events
record actor, action and subject reference plus small metadata (counts, names,
revision numbers). They never record document bodies, note text, file content,
credentials or filesystem paths.

## 10. Serving the dashboard

`apps/web` is plain ES modules and CSS with **no build step**, and stays that
way — no React or Vite migration is required or wanted. The same Fastify
service serves that directory statically on the same origin as `/pilot/v1`,
from `COCURRENT_PILOT_WEB_DIR`, with an SPA fallback to `index.html` that never
shadows `/pilot`, `/demo`, `/v1`, `/healthz` or `/readyz`. The listener stays
loopback-only. Only `.html`, `.js`, `.css`, `.svg`, `.png`, `.woff2` and `.json`
are served, path traversal is refused, and no directory listing is produced.

**Required change in `apps/web/index.html` (Aditya 2).** The current meta CSP is
`connect-src 'none'; form-action 'none'`, which blocks login and polling no
matter what the server sends — a meta policy and a header policy intersect, so
the stricter one wins. It must become:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'
```

Same origin, so `connect-src 'self'` is the whole allowance needed. The server
additionally sets `Content-Security-Policy` with `frame-ancestors 'none'`,
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` as response
headers, which a meta tag cannot express.

All dashboard `fetch` calls use `credentials: "same-origin"` so the session
cookie is sent, and mutations rely on the browser's automatic `Origin` header
for the CSRF check in §3.1.

## 11. Configuration

| variable | default | meaning |
|---|---|---|
| `COCURRENT_PILOT_ENABLED` | `0` | mount `/pilot/v1` |
| `COCURRENT_PILOT_DATA_DIR` | — | private runtime dir for uploaded file bytes |
| `COCURRENT_PILOT_WEB_DIR` | — | `apps/web` directory to serve; unset = not served |
| `COCURRENT_PILOT_SECURE_COOKIES` | `0` | force `Secure` on the session cookie |
| `COCURRENT_PILOT_ALLOWED_ORIGINS` | own origin | extra CSRF-allowed origins |
| `COCURRENT_PILOT_SESSION_TTL_HOURS` | `12` | browser session lifetime |

First admin: `node apps/server/dist/pilot-bootstrap-cli.js` — interactive, reads
the password from the TTY without echo, refuses to run non-interactively, and
never accepts a password as an argument or environment variable.

## 12. Command-extension operations

Added for the `/co-current` command surface. Everything below reuses the
existing routes, the single context builder and the single authorization
system. There is no second builder and no second auth path.

### 12.1 Credential precedence

Each route accepts **exactly one** credential kind, named in the matrix below.

* A route marked **device** reads only `Authorization: Bearer <credential>`.
  It never falls back to the session cookie, even if one is present.
* A route marked **browser** reads only the session cookie. A device
  credential on a browser route is `UNAUTHENTICATED`, never silently ignored.
* A route marked **either** picks the **device credential first** when an
  `Authorization: Bearer` header is present. Sending both a device credential
  and a session cookie to such a route is refused with `INVALID_INPUT`
  ("mixed credentials"), so an ambiguous request can never resolve to whichever
  identity happens to have more authority.

A device credential fixes the user and the project. It cannot name another
project, act as another user, create a membership, or reach any administration
route. Membership, task role, **authority** and revocation are re-resolved from
the database on **every** authenticated request; there is no cached identity
anywhere, so a PM demoted to member loses the publishing rows below on their
device's very next call.

A device on an `either` route may act only within its **paired project**: a
`:projectId` in the path that is not the device's own project answers
`NOT_FOUND`, exactly as a non-member browser caller would.

**Browser-only, without exception:** every administration route (§5), pairing
preview and approval (§4.1), device revocation, and proposal review and
publication (§15). Those are human acts in a signed-in browser and a device
credential is refused on all of them. Browser mutations keep the §3.1 `Origin`
check whether or not the route also accepts a device credential.

### 12.2 Operation and authorisation matrix

| # | Operation | Method + route | Auth | Role required | Project scope | Errors |
|---|---|---|---|---|---|---|
| 1 | Device identity / status | `GET /pilot/v1/device/me` | device | any member | the device's own project, fixed | 401 |
| 2 | Current context for the device | `GET /pilot/v1/context/current?knownBundleHash=` | device | any member | own project | 401, 422 |
| 3 | Inspect a member's context | `GET /pilot/v1/projects/:projectId/context-preview?memberId=` | browser | self, or PM in project, or Admin | path project | 401, 403, 404, 422 |
| 4 | Authorized graph read (explanation) | `GET /pilot/v1/projects/:projectId/knowledge` | either | any member | path project; a device may read only its own | 401, 404 |
| 5 | Full graph read (authoring a replacement) | `GET /pilot/v1/projects/:projectId/knowledge/full` | either | PM or Admin | path project; a device only its own | 401, 403, 404 |
| 6 | Validate a knowledge document | `POST /pilot/v1/projects/:projectId/knowledge/validate` | either | PM or Admin | path project; a device only its own | 400, 401, 403, 404 |
| 7 | Import (replace) knowledge | `POST /pilot/v1/projects/:projectId/knowledge/import` | either | PM or Admin | path project; a device only its own | 400, 401, 403, 404, 409 |
| 8 | List files | `GET /pilot/v1/projects/:projectId/files` | either | any member | path project | 401, 404 |
| 9 | File metadata | `GET /pilot/v1/projects/:projectId/files/:fileId` | either | visible to caller | path project | 401, 404 |
| 10 | Download file bytes | `GET /pilot/v1/projects/:projectId/files/:fileId/download` | either | visible to caller | path project | 401, 404 |
| 11 | Upload raw bytes | `POST /pilot/v1/projects/:projectId/files` | either | any member | path project; a device only its own | 400, 401, 403, 404, 413, 415 |
| 12 | Share a file | `POST /pilot/v1/projects/:projectId/files/:fileId/share` | either | PM or Admin **and** the file must already be visible to them | path project; a device only its own | 400, 401, 403, 404 |
| 13 | List notes | `GET /pilot/v1/projects/:projectId/notes` | either | any member, audience-filtered | path project | 401, 404 |
| 14 | Publish a note | `POST /pilot/v1/projects/:projectId/notes` | either | PM or Admin | path project; a device only its own | 400, 401, 403, 404 |
| 15 | Submit a proposal | `POST /pilot/v1/projects/:projectId/proposals` | either | any member | path project; a device may propose only in its own | 400, 401, 403, 404 |
| 16 | List proposals | `GET /pilot/v1/projects/:projectId/proposals` | either | author sees own; PM/Admin see all | path project | 401, 404 |
| 17 | Read a proposal | `GET /pilot/v1/projects/:projectId/proposals/:proposalId` | either | author or PM/Admin | path project | 401, 404 |
| 18 | Review a proposal | `POST /pilot/v1/projects/:projectId/proposals/:proposalId/review` | **browser only** | PM or Admin | path project | 400, 401, 403, 404, 409 |
| 19 | Publish an accepted proposal | `POST /pilot/v1/projects/:projectId/proposals/:proposalId/publish` | **browser only** | PM or Admin | path project | 400, 401, 403, 404, 409 |
| 20 | Session event | `POST /pilot/v1/sessions/events` | device | any member | own project | 400, 401, 429 |
| 21 | Session activity | `GET /pilot/v1/projects/:projectId/sessions` | browser | own sessions; PM/Admin all | path project | 401, 404 |
| 22 | Project activity feed | `GET /pilot/v1/projects/:projectId/activity` | browser | any member | path project | 401, 404 |

Every browser mutation additionally requires the §3.1 `Origin` check and
answers `FORBIDDEN` without it.

### 12.3 Device identity and status

`GET /pilot/v1/device/me` → `PilotDeviceIdentity`: device (id, name, createdAt,
lastSeenAt), user (id, username, displayName), organization, project,
`authority`, `taskRole`, `contextRevision`, and `latestSession` — the most
recent `PilotSessionActivity` for **this device**, or null.

That is the whole safe identity surface: enough for a status line, and nothing
else. No credential, no other project, no member list, no filesystem path.

`latestSession` keeps the §8bis semantics exactly. `recentActivity` is the
freshness of received events and never a claim that a Claude process is running,
and `preparedTaskRole` / `preparedContextRevision` / `preparedBundleHash` remain
frozen at issue time and distinct from the current values in the same payload.

## 13. Mutation receipts

Every publishing mutation returns the state it actually committed, in the same
response, from the same transaction. No client infers a revision from a later
context fetch, because that fetch can race another publisher.

| mutation | result type | carries |
|---|---|---|
| `POST .../notes` | `PilotNoteResult` | saved `note` (with its id), `actor` (userId, username, authority), the note's `audience`, resulting `contextRevision` |
| `POST .../files/:fileId/share` | `PilotFileShareResult` | saved `file`, `audience`, `actor`, resulting `contextRevision` |
| `POST .../files` | `PilotFileUploadResult` | saved `file`, unchanged `contextRevision` (a private upload moves nothing) |
| `POST .../knowledge/import` | `PilotKnowledgeImportResult` | new `revision`, resulting `contextRevision` |
| `POST .../proposals/**` | `PilotProposalResult` | saved `proposal`, `note` on publish, resulting `contextRevision` |

`PilotNoteResult` and `PilotFileShareResult` are **new result types**, not
changed shapes: the previous payloads are still present, nested under `note`
and `file`. A consumer already reading `data.id` moves to `data.note.id`.

On failure the mutation returns an explicit error and has written nothing.
**Do not automatically retry a non-idempotent mutation after an uncertain
response** — a timed-out note publication may well have committed. Show the
error and let a human re-read. No idempotency keys are defined in this release;
if one is added it will be scoped to (actor or device, project, operation,
request payload) together, never to a client-chosen id alone.

## 14. Knowledge validation, replacement and impact

### 14.1 One runtime validator

`validateKnowledgeImport(input: unknown): KnowledgeValidation` is exported from
`@cocurrent/contracts` (`packages/contracts/src/pilot-validate.ts`). It is pure:
no clock, no I/O, no randomness. The import route, the validation route and any
conversion workflow all call this one function, so they cannot disagree.

TypeScript types are not runtime validation. `PilotKnowledgeImport` describes
the shape for a compiler; `validateKnowledgeImport` is the rule that actually
runs. Never hand-roll a second check.

`normalisePilotTaskRole` is exported alongside it and is the single rule for a
membership role, an audience `roleKey` and a node `roleKeys` entry.

### 14.2 Validation route (no side effects)

`POST /pilot/v1/projects/:projectId/knowledge/validate`, PM/Admin, body
`{ document }` → `PilotKnowledgeValidationResult`: `valid`, `problems`,
`nodeCount`, `edgeCount`, `currentKnowledgeRevision`, `contextRevision`, and
`impact` when valid. **This route writes nothing** — no revision, no
`contextRevision` bump, no audit event.

### 14.3 Import replaces; earlier revisions survive

An import **replaces the current knowledge document in full**. It is not a node
merge: a node absent from the new document is absent from the new current
revision. Every earlier revision stays immutable and readable through
`PilotKnowledgeView.history`.

Request body is now `PilotKnowledgeImportRequest`:

```json
{ "expectedKnowledgeRevision": 3, "document": { "schemaVersion": "1", … } }
```

`expectedKnowledgeRevision` is the revision the publisher believes is current.
It is checked **atomically inside the transaction that writes the new
revision**, against the row the write locks — not read first and trusted. A
mismatch is `CONFLICT`, nothing is written, and the message names both
revisions. **Initial case:** a project that has never had a knowledge document
has current revision `0`; the first import sends `expectedKnowledgeRevision: 0`
and produces revision `1`.

The import document keeps exactly the frozen §6.1 fields. Unresolved extraction
questions, commentary and rationale do **not** belong in it — they belong on a
proposal (§15), which has typed fields for them. No speculative schema fields
are added.

### 14.4 Reviewing replacement impact

`PilotKnowledgeImpact` (returned by the validate route) lists
`addedNodeIds`, `removedNodeIds`, `changedNodeIds`, `addedEdgeIds`,
`removedEdgeIds` and `roleImpact` — per task role, the visible node count
before and after. Removals are therefore visible **before** committing.

`GET /pilot/v1/projects/:projectId/knowledge/full` returns the **unfiltered**
current document, PM/Admin only, project-scoped. It exists so a replacement is
authored against the whole graph. **Never build a whole-project replacement
from the role-filtered `GET .../knowledge` view** — that view omits every node
the caller's task role cannot see, and importing it would silently delete them
all. This management read is explicit and grants nothing outside its project.

## 15. Proposals

### 15.1 States

```
          submit              review(accept)               publish
  (none) --------> pending ---------------------> accepted ----------> published
                      |                            ^  |               (terminal)
                      |          refreshed review  |  | review(reject)
                      |          (accept again)    +--+ + required reason
                      | review(reject)                |
                      v                               v
                   rejected  (terminal)  <------------+
```

* Any **current member** may submit, from a browser session or a device
  credential (`submittedVia` records which).
* The server generates `id`, `createdAt`, and `state: "pending"`. There is no
  `state` or `approved` field in the request body; a client-supplied approval
  is not accepted anywhere in this API.
* **Pending and rejected proposals never enter published context.** Nothing in
  the context builder reads the proposals table.
* Visibility: the author, plus PM and Admin reviewers of that project. Anyone
  else gets `NOT_FOUND`.
* Review and publish are **browser-only**, PM/Admin, with the `Origin` check.
  A device credential is refused on both — the human review transition is a
  browser act.

### 15.2 Persisted fields

Author (`authorUserId`, `authorUsername`, `authorMemberId`, `authorTaskRole`
frozen at submission), `title`, `requestedChange`, `rationale`,
`affectedSourceRefs`, `expectedImpact`, `unresolvedQuestions`, plus the
**baseline**: `baseContextRevision` and `baseKnowledgeRevision` (null when the
project has no knowledge document).

Review adds `reviewerUserId`, `reviewerUsername`, `reviewedAt`,
`reviewedAgainstContextRevision`, `reviewedAgainstKnowledgeRevision` and
`reviewReason` (**required** on a rejection).

The baseline and the reviewed-against revisions are kept **separately and
permanently**: what the author wrote against and what the reviewer actually
read are different facts and neither overwrites the other.

Bounds are in `PILOT_PROPOSAL_LIMITS`: title 200, requestedChange 4000,
rationale 4000, expectedImpact 2000, 32 sourceRefs of 200, 16 unresolved
questions of 500, review reason 2000. Field allowlists are enforced on all
three bodies; an unknown property is `INVALID_INPUT`.

### 15.3 Revision conflicts

* **Review** takes `reviewedAgainstContextRevision`. If it does not equal the
  project's current revision, the reviewer is looking at stale state and the
  call is `CONFLICT`.
* **Publish** takes `expectedContextRevision`, which must equal **both** the
  project's current revision **and** the proposal's
  `reviewedAgainstContextRevision`. If the project moved since the review, this
  is `CONFLICT` with a detail saying a refreshed review is required. Intervening
  knowledge is never silently overwritten.

### 15.3a Refreshed review

When project state advances after a proposal was accepted, publication is
blocked until a human looks again. Recovery is an explicit act, never automatic:

* `POST .../proposals/:id/review` is accepted on a proposal that is already
  `accepted`, by a browser-authenticated PM or Admin, with the current
  `reviewedAgainstContextRevision`. `decision: "accept"` keeps the state
  `accepted` and records the **new** reviewed-against revisions; publication is
  then unblocked. `decision: "reject"` moves it to `rejected` with its required
  reason.
* **Publication never refreshes a review itself.** It only checks. A stale
  accepted proposal is `CONFLICT` until a human re-reviews it, and that is the
  whole point of the check.
* `published` and `rejected` stay terminal. A review on either is `CONFLICT`.

Every review — first or refreshed — is appended to `PilotProposal.reviews` as a
`PilotProposalReview` with its own reviewer, decision, reason, timestamp and
reviewed-against revisions. Nothing is overwritten: the top-level `reviewer*`
and `reviewedAgainst*` fields mirror the **latest** review, and the full history
stays readable beside them. `baseContextRevision` and `baseKnowledgeRevision`
are written once at submission and are never touched by any review.

### 15.4 Publication is one transaction

Publish locks the proposal row (`SELECT … FOR UPDATE`), re-checks the state and
the revision, inserts the note, bumps `contextRevision`, and marks the proposal
`published` with `publishedNoteId`, `publishedContextRevision`, `publishedAt`
and reviewer attribution — all in one committed transaction.

* Two concurrent review clicks cannot publish twice: the second finds the state
  already `published` and gets `CONFLICT`.
* A failed publication leaves the proposal **not** published; there is no
  intermediate state to recover from.
* The dashboard presents an **editable note** — title, body and explicit
  audience — before publishing. The server publishes exactly that note.

Publishing an accepted proposal writes a **decision note**, and nothing else.
It does not rewrite the knowledge graph. Changing the graph is the explicit
import workflow of §14.3, and the dashboard must label it that way.

### 15.5 Activity feed

`GET .../activity` records proposal transitions as `proposal.submitted`,
`proposal.reviewed` (once per review, including a refreshed one) and
`proposal.published`, carrying only the proposal id, the resulting state and
the resulting revision. **It never carries proposal
text, rationale, unresolved questions or source references**, so the project
feed cannot leak proposal content or private source metadata to a member who
may not read the proposal itself.

## 16. Declared work intent — REVIEW PROPOSAL, NOT FROZEN

**Status: PROPOSED. Not frozen, not human-approved, and not part of the frozen
surface above.** Drafted by the post-hackathon context session on branch
`codex/live-context-sync` as an explicit contract-change request to Aditya 1,
per section 12. It adds routes and types and changes none that exist. The
implementation ships behind these exact shapes so a reviewer can read code and
contract together; approving the revision is a separate human act (R04).

Types: `PilotWorkIntent`, `PilotDeclaredScope`, `PilotScopeConflict`,
`PilotDeclareIntentRequest`, `PilotIntentDecision`, `PilotWorkIntentPage`, and
the `PILOT_INTENT_*` constants, all in `packages/contracts/src/pilot.ts` under a
section marked PROPOSAL.

### 16.1 What a declaration is, and is not

A work intent is what a session SAYS it means to change: a task summary, the
paths, components and contracts it expects to touch, the shared symbols it
declares and the shape it declares for each, its current phase, and its own
short progress note.

It is **not** observed saved-file evidence, **not** approval, **not** proof that
a process is running, and **not** a lock. Nothing here can stop a filesystem
write (R10). A truthful statement of intent is useful before a single file is
saved, which is exactly why it is stored apart from evidence, and why nothing in
the context builder reads these tables — a declaration can never reach a context
bundle.

### 16.2 Routes

| route | credential | purpose |
|---|---|---|
| `POST /pilot/v1/work-intents` | device | declare or advance THIS session's claim |
| `GET /pilot/v1/work-intents/current?sessionKey=…` | device | read this session's own claim back |
| `GET /pilot/v1/projects/:projectId/work-intents` | browser or device | live claims in the project |
| `POST /pilot/v1/projects/:projectId/work-intents/:intentId/release` | PM or Admin | release an abandoned claim |

Identity is never client-supplied, exactly as in section 8bis.1: the body
carries no `projectId`, `memberId`, `userId` or `taskRole` and is refused if it
does. The role recorded is the role AT DECLARATION and is frozen there, like a
prepared context role. `GET .../current` for another session's key answers
`NOT_FOUND`, indistinguishable from a key that does not exist.

### 16.3 Scope identity

`scope.paths` are relative POSIX paths; an absolute path or a traversal is
refused. Two paths overlap when they are equal or one contains the other, by
whole path segment: `apps/server` contains `apps/server/src`, and does not match
`apps/server-readiness`.

`scope.symbols` maps `"<module or contract scope>#<name>"` to the declared
shape. **The scope half is mandatory.** `CreateUserResponse#userId` is a field
two sessions genuinely share; a bare `userId` would reserve every local variable
of that name in the project, so it is refused with `INVALID_INPUT`.

### 16.4 Conflict severity

| kind | severity |
|---|---|
| `same_path`, `same_component`, `same_contract`, `shared_symbol` | `warning` |
| `incompatible_interface` | `blocking` |

An overlap is a coordination RISK, not a proven Git conflict: two sessions
editing one file may never collide, and the runner's existing evidence remains
the only source for actual assembly failures. Only one symbol declared with two
different shapes is blocking, because that cannot be resolved by sequencing.

`scopeEligibility` and the reason codes reuse the vocabulary `decideCanStart`
consumes (`packages/contracts/src/boundaries.ts`): `granted` / `no_lease` /
`conflict`, with `SCOPE_CONFLICT` and `SCOPE_NOT_LEASED`. The pilot cannot call
`decideCanStart` — it has no approved spec revision and no domain bundle — so
`apps/server/src/pilot/intents.ts` mirrors the scope half of that rule and a
parity test pins the mirror to the original.

`coordinatedStart: false` means the work is not coordinated. It is never
permission, and it is never a prohibition.

### 16.5 Leases, staleness and ending

A declaration holds a lease for `PILOT_INTENT_LIMITS.leaseSeconds`; declaring
again refreshes it. Past expiry the claim is reported with
`leaseState: "stale"` and **is still compared**: an unrefreshed lease says
nobody refreshed it, never that the participant stopped editing. A claim ends
only by an explicit `finished` or `released` phase, or a PM release — an abrupt
exit never reaches the server, which is why expiry and ending are separate
facts. A finished session declaring again opens a NEW claim rather than reviving
the old one.

### 16.6 Concurrency and idempotency

`requestId` is required. Replaying it with identical canonical content returns
the existing state unchanged; replaying it with different content answers
`CONFLICT`. The canonical content excludes the transport credential, the
`requestId` itself and both expected-revision fields, because those are
authentication and concurrency control rather than what was declared. A
`requestId` already superseded is not remembered: `expectedRevision` is what
protects a stale retry, and a mismatch answers `CONFLICT`. A supplied
`expectedContextRevision` that no longer matches the project also answers
`CONFLICT`.

### 16.7 Progress visibility

The task `summary` and the declared scope are project-visible; coordination is
the point. The agent-written `progress` narrative is delivered only to its
author, to a PM or Admin, and to a session whose own live declared scope
overlaps it. Every other reader receives `progress: null` — not a truncation —
so "nothing written" stays distinguishable from "not yours to read". No
transcript is read, stored or inferred anywhere in this section.

### 16.8 Activity feed

`intent.declared` and `intent.released` carry the intent id, the phase, the
resulting revision, the conflict COUNT and `coordinatedStart`. They never carry
the summary, the progress narrative or the declared scope, so the project feed
cannot leak a declaration to a member who may not read it.

## 12. Change control

Aditya 2 and Aditya 3: send contract-change requests to Aditya 1. Do not edit
`packages/contracts/src/pilot.ts`, root manifests or the lockfile.

Last updated: 2026-09-09 (section 16 added as a review proposal; sections 1-15 unchanged)
