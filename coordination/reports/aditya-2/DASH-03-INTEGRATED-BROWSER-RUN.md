# Aditya 2 — integrated browser run against backend 1f8f823

Date 2026-09-07. Real Chrome over CDP, real Fastify service, real PostgreSQL 16,
real migrations, real scrypt login. No stub anywhere in this run.

Runtime: my own container `cc-aditya2-pilot-pg` on 127.0.0.1:15461 and the
service on 127.0.0.1:4361, both chosen to avoid every port and container that
was already in use. Node v24.20.0. Nothing shared with another agent, nothing
deployed, the dedicated server untouched.

## FINDING 1 (superseded by 8169a34) — demo-cli.js is not the pilot entry point

Recorded against 1f8f823, and **resolved by 8169a34**, which supplies
`apps/server/dist/pilot-serve-cli.js`. Kept here because the original wording
called it a bug in `demo-cli.js`, and that was the wrong reading.

What I observed at 1f8f823, following RUNBOOK.md §5 as written:

```
export COCURRENT_PILOT_ENABLED=1
export COCURRENT_PILOT_DATA_DIR=/abs/private/dir
export COCURRENT_PILOT_WEB_DIR=/abs/path/apps/web
node apps/server/dist/demo-cli.js
curl -s http://127.0.0.1:4361/pilot/v1/auth/me
# {"message":"Route GET:/pilot/v1/auth/me not found","error":"Not Found","statusCode":404}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4361/     # 404
```

`demo-server.ts:227` mounts `registerPilot` + `registerStatic` only when an
optional `pilot` option is present, and `demo-cli.ts` never passes it, so the
`COCURRENT_PILOT_*` variables were read by nothing on that path.

**That is by design, not an oversight.** `pilot-serve-cli.ts` states the reason:
`demo-cli.js` needs a trusted bootstrap naming an approved graph, ref and
profile with recorded digests, and wiring a dashboard into it would have meant
inventing approval state to make the dashboard testable. The two entry points
are now distinct on purpose:

| entry point | serves | use it for |
|---|---|---|
| `pilot-serve-cli.js` | `/pilot/v1` + the static dashboard, loopback only, no verification runtime | dashboard and connector integration — **the supported path** |
| `demo-cli.js` | the `/demo/*` verification runtime | when those endpoints are wanted on the same port; it does not serve the pilot surface |

The real defect at 1f8f823 was therefore documentation, not code: RUNBOOK.md §5
pointed at `demo-cli.js` for a bring-up it cannot perform. My workaround at that
commit — launching the built modules from a scratch script that supplied the one
missing option — is obsolete and has been dropped.

## FINDING 2 (open) — proposals routes are not answering

`GET /pilot/v1/projects/:id/proposals` answers Fastify's own 404 at 1f8f823 and
still at 8169a34, so the Proposals screen has never been integration-tested.
Expected — it is pending.

Dashboard change made for it: a 404 whose body is **not** a pilot envelope is
reported as `ENDPOINT_UNAVAILABLE`, "this endpoint is unavailable on this
server", never as the contract's `NOT_FOUND`. Telling a user they lack access
when the endpoint is not there would be wrong. The wording deliberately stops at
what is observable: the response cannot distinguish an unbuilt feature from a
disabled surface from a path routed elsewhere, so the screen says so and guesses
at none of them. It needs no change when the routes land.

## Verified in a real browser against the real API

| # | Check | Result |
|---|---|---|
| 1 | Dashboard served same-origin from `COCURRENT_PILOT_WEB_DIR` | pass — `/` 200, `/styles/app.css` 200, `/src/main.js` as `text/javascript; charset=utf-8` |
| 2 | Meta CSP permits login and polling | pass — no CSP violation in any run |
| 3 | Login failure | pass — "the username or password is incorrect", `UNAUTHENTICATED`, requestId |
| 4 | Login success and `auth/me` | pass — signs in as PM, memberships and project selector populated |
| 5 | Session cookie is HttpOnly | pass — `document.cookie` is empty while signed in |
| 6 | CSRF: mutation without `Origin` | pass — `FORBIDDEN`, "an Origin header is required on a browser mutation" |
| 7 | Hierarchy from real data | pass — org → project (context revision) → two memberships, graph and table |
| 8 | PM role edit | pass — PM sees `taskRole` only; `"PAYMENTS"` stored as `payments` by the server's own normalisation; graph refetched and updated |
| 9 | Knowledge graph is role-filtered by the server | pass — PM as `reviewer` sees 2 of 4 nodes and **0 edges**, because both edges touch withheld nodes |
| 10 | Revision history attribution | pass — "Revision 1 — a2admin (admin)" |
| 11 | Import: invalid document | pass — server's per-field problems rendered (`schemaVersion must be "1"`, `nodes[0].id must not be empty`, `edges[0].source names no node…`); publish stays disabled; nothing written |
| 12 | Import: replacement impact before publishing | pass — "removes 2 item(s) that are current today", added/removed/changed node and edge ids, and per-role visible-node counts (`backend 3 → 4`, `frontend 3 → 2`) |
| 13 | Import: publish | pass — "Published revision 2 … context revision is now 3"; graph refetched |
| 14 | Import: stale `expectedKnowledgeRevision` | pass — after a competing import, publish answers `CONFLICT` with "expectedKnowledgeRevision 2, current 3"; the impact preview is cleared, publish disabled, and the user is told to re-check. **No silent resubmission.** |
| 15 | Upload | pass — real SHA-256, "private until shared, so context revision is unchanged at 4" |
| 16 | Share | pass — `" BACKEND "` normalised to `backend` server-side; row becomes "Shared — Roles: backend", attributed "pat (pm)" |
| 17 | Uploader vs sharer shown separately | pass |
| 18 | Note publication receipt | pass — "…as pat (pm). Project context revision is now 6" (from the receipt; not labelled a note revision) |
| 19 | Context inspector | pass — real bundle hash, 929 of 8000 characters, 4 items, server's rendered text verbatim |
| 20 | Inclusion reasons and authority | pass — knowledge "by admin" (the importer), note and file excerpt "by pm" (the **sharer**), each with its real `sourceRef` |
| 21 | Pairing: unknown code | pass — server's `NOT_FOUND`, nothing approved |
| 22 | Pairing: preview then approve | pass — real device name, project, organization, expiry; then approved by pat |
| 23 | No credential reaches the browser | pass — page text contains no `pollSecret`, no `deviceCredential`, no 43-character token |
| 24 | Connector claims the credential once | pass — first poll issues it, second returns null |
| 25 | Device list and PM revoke within the project | pass — revoked in the UI, row flips to "Revoked" with the timestamp |
| 26 | Revocation takes effect on the next request | pass — `UNAUTHENTICATED`, "the device credential is revoked or no longer identifies a member" |
| 27 | Session activity from real device events | pass — "Event received in the last 30s", `context.prepared`, current and prepared hashes shown separately, server clock labelled |
| 28 | No process-state wording | pass — no "online", "offline", "idle", "alive" |
| 29 | Audit log from real events | pass — pairing requested/approved, credential issued, context delivered, session started, preparation reported, task role changed |
| 30 | Member (not PM) visibility | pass — import refused with a reason and no file input; no note publisher; no share form; inspector offers only themselves |
| 31 | Member cannot preview another member's context | pass — refused by the server |
| 32 | **Polling preserves a typed form** | pass — text typed into a real focused field survived 9 s (two poll cycles) |
| 33 | **Polling preserves a server error** | pass — `INVALID_INPUT` "body is required" with its requestId still on screen after 9 s, form contents intact |

Screenshots: `evidence/aditya-2-dashboard/live-01-hierarchy.png`,
`live-02-import-impact.png`.

## Not verified, and why

* **Proposals** — routes absent (blocker 2). The UI is written and unit-tested;
  it has never spoken to a server.
* **Mixed credentials** (cookie + `Authorization` together) — my only device
  credential was already revoked when I tried, so the `UNAUTHENTICATED` I got
  proves revocation, not mixed-credential rejection. Untested; do not count it.
* **Upload 413/415 from the server** — the dashboard refuses both before
  sending, so the server's own limits were not exercised through the browser.
* **`CONTEXT_TOO_LARGE`** — no project in this run came near 8000 characters.
* **Multi-project identity grouping** in the hierarchy — one project only.
* **A second concurrent browser session** — polling was only ever observed with
  one signed-in user at a time.

## Note on credentials used

The bootstrap admin password was generated with `openssl rand`, fed to the
interactive CLI through a pty by `expect`, and never printed. An earlier attempt
echoed a generated password into the session transcript; that database was
destroyed and recreated, and the password rotated, before any further work. The
two demo accounts use obviously synthetic passphrases on a throwaway local
database and are not credentials for anything.
