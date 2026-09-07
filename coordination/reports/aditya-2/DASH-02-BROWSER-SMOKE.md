# Aditya 2 — browser smoke run, dashboard at c57c490 + poll fix

Date 2026-09-07. Chrome 152, isolated profile, driven over CDP.

## What it ran against — read this first

**Not Aditya 1's server.** `apps/server/src/pilot/` and
`apps/server/migrations/0005_pilot.sql` were still uncommitted in Aditya 1's
worktree, so there was no server commit to point at. The run used a throwaway
stand-in that speaks the frozen envelope, kept in a scratch directory and
deliberately **not committed**: it is a test harness, not a fallback. The
dashboard has no fixture mode — without a server it fails visibly.

So this run is evidence about **the dashboard's behaviour given contract-shaped
responses**: routing, permission-driven visibility, request shapes, error
rendering, wording rules, CSP and module loading. It is **not** evidence that
any endpoint works, that authentication is correct end to end, or that the
`Origin`/CSRF check passes. Those need Aditya 1's implemented commit and a real
Postgres runtime, and I will re-run then.

## Verified in the browser

| # | Check | Result |
|---|---|---|
| 1 | Page loads under the new meta CSP; all ES modules resolve | pass — no CSP violation, no module error |
| 2 | Signed out → login screen, whatever route was requested | pass |
| 3 | Login failure shows the server's message with code and requestId, stays signed out | pass — `UNAUTHENTICATED`, `request req-stub-1` |
| 4 | Login success → dashboard, identity and memberships from `auth/me` | pass |
| 5 | Return path survives login (`#/devices/pair` → login → back to `#/devices/pair`) | pass |
| 6 | Hierarchy renders real membership data as a graph and as a table | pass — org → project → 2 memberships |
| 7 | Node selection opens the correct detail panel and survives 26 s of polling | pass |
| 8 | PM sees a task-role field only; no authority control, with the reason stated | pass |
| 9 | Knowledge graph draws only what the API returned | pass — as `reviewer`, 2 of 4 nodes and **0 edges**, because both edges touch nodes the server withheld |
| 10 | Knowledge node selection shows the right node, role audience and source refs | pass |
| 11 | Import tab refuses a member with an explanation and renders no file input | pass |
| 12 | Context inspector prints the server's rendered text verbatim, with revision, bundle hash, character count | pass |
| 13 | Every included item shows its kind, inclusion reason, authority and sourceRef | pass — 7 items; the file excerpt is attributed `by pm`, the **sharer**, and marked `shortened` |
| 14 | The inspector states a preview is not evidence a Claude session read anything | pass |
| 15 | A member's inspector offers only themselves | pass — one option, "A member may inspect only their own context." |
| 16 | Files show uploader and sharing actor separately | pass — uploaded by `rio`, shared by `pat (pm)` |
| 17 | A private upload is labelled as being in no context bundle | pass |
| 18 | Unsupported file type refused **before** upload | pass — `.pdf` refused, nothing sent |
| 19 | Over-size file refused before upload | pass — 256.0 KiB over the 256 KiB limit |
| 20 | Notes: publisher form hidden from a member; role-targeted note filtering is the server's | pass |
| 21 | Pairing: unknown code → the server's `NOT_FOUND`, nothing approved | pass |
| 22 | Pairing: preview shows device, project, organization, state and expiry before any approval | pass |
| 23 | Pairing: explicit approval, and **no credential anywhere in the page** | pass — page text contains no `pollSecret`, `deviceCredential` or `Bearer` |
| 24 | Proposals: `accepted` is labelled "Accepted — not published" | pass |
| 25 | Stale accepted proposal blocks publication until a refreshed review | pass — banner naming both revisions, and every publish field disabled |
| 26 | A review `CONFLICT` shows the server's message and asks for a fresh review; nothing is resubmitted | pass — one request, no retry |
| 27 | Session activity is worded as observed recency, never process state | pass — no "online", "offline", "idle"; current and prepared context kept apart, staleness shown |
| 28 | Setup is hidden from a non-admin | pass |

Screenshots: `evidence/aditya-2-dashboard/`.

## Defect found and fixed during the run

**The five-second poll destroyed in-progress work.** A background refresh
replaced the whole async block, which threw away a half-typed form and — worse —
the error the server had just returned. A reviewer would click Reject, see the
CONFLICT, and watch it vanish a few seconds later.

Fixed in `apps/web/src/pilot/ui.js`: a poll tick is skipped while focus is
inside that block, and resumes on the next tick after the user moves on. An
explicit Refresh and every post-mutation refetch are unaffected.

## Not verified

* Anything about the real server: authentication, the `Origin`/CSRF check,
  cookie flags, throttling, real validation problems, real impact computation,
  a real 413/415 from an upload, real device-credential separation.
* Rendering assertions in the automated suite — there is no jsdom in this
  workspace (request filed in DASH-01). The 96 tests are DOM-free.
* Multi-project identity grouping in the hierarchy: the code groups by `userId`
  across every project the caller can read, but the run had one project, so the
  "also assigned to" panel was never exercised with real data.
