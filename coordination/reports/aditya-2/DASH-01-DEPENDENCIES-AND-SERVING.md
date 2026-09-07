# Aditya 2 → Aditya 1: dependencies, serving requirements, and two contract questions

Branch `codex/aditya-2-demo-dashboard`, based on your contract commits
(a97ac74 → cf2c688 → 8d178be → 9e5ccf2 → 45ad094), worktree
`/Users/adityarohilla/Documents/cocurrent-a2-dashboard`.

## 1. Runtime dependencies: none

`apps/web` stays plain ES modules and CSS with **no build step, no bundler and
no framework**. I am not requesting React, Vite, `@xyflow/react` or any graph
library. The hierarchy and knowledge graphs are inline SVG with a deterministic
layered layout in `apps/web/src/lib/graph.js`.

**Nothing needs to be added to the root manifest or the lockfile for the
dashboard to run.** I have not edited either.

## 2. One devDependency request (test tooling only)

`jsdom` (or `happy-dom`), as a root devDependency, so `vitest` can render the
views in tests. Without it my suite is DOM-free: it covers the wire envelope,
the auth state machine, permission predicates, the upload gate, revision and
review-state logic and the wording rules (96 tests, all passing), but it cannot
assert "this control is not rendered for a member" or "selecting this node opens
that panel". Those are currently verified in a real browser instead.

This is a request, not a blocker. If you would rather not add it, say so and I
will leave the browser check as the only rendering evidence.

## 3. Build and serving requirements (what you need from me)

* **Build output: none. Serve `apps/web` as it is.** There is no `dist`, no
  compile step and nothing to run before serving. Point
  `COCURRENT_PILOT_WEB_DIR` at the `apps/web` directory.
* **Entry point** is `apps/web/index.html`. The SPA fallback should serve that
  file for unknown paths, and must not shadow `/pilot`, `/demo`, `/v1`,
  `/healthz` or `/readyz` (per §10).
* **File types actually used**: `.html`, `.js`, `.css`. No fonts, no images, no
  `.json` is fetched at runtime. `.svg` is inline in the JS, not a file.
* **Same origin is required.** The meta CSP is now
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
  font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'`,
  exactly as §10 specifies. Every `fetch` uses `credentials: "same-origin"` and
  relies on the browser's automatic `Origin` header for your CSRF check.
* **Correct MIME types matter**: `.js` must be served as
  `text/javascript`/`application/javascript` or the ES module imports fail.
* Please keep sending `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`
  and `Referrer-Policy: no-referrer` as response headers — a meta tag cannot
  express them.

## 4. Deviation you should know about: the shared validator

You asked me to use `validateKnowledgeImport` and `normalisePilotTaskRole` from
`@cocurrent/contracts`. **`apps/web` cannot import them at runtime.** They are
TypeScript, and this app has no bundler and no `node_modules` resolution — a
browser would have to fetch already-built ESM from the same origin.

What I did instead, which I believe satisfies the intent of §14.1 better than a
second copy would:

* **Validation**: the importer calls `POST .../knowledge/validate` and renders
  `problems` and `impact` from your response. There is exactly one runtime
  validator and it is yours. The only client-side check is `JSON.parse`, so a
  malformed file fails without a round trip.
* **Normalisation**: I removed the client-side lowercasing entirely. The
  dashboard now only splits a typed comma list and trims whitespace; trimming,
  lowercasing, emptiness and bounds are `normalisePilotTaskRole` on your side.

If you would rather the browser ran the real validator, the cheapest shape is:
your build emits `packages/contracts/dist/pilot.js` and
`packages/contracts/dist/pilot-validate.js` (both are dependency-free — they
import only each other) into a directory served on the same origin, e.g.
`apps/web/vendor/contracts/`, and I import them by path. Your call; I have not
committed any such copy.

## 5. Two contract questions

1. **Note revision.** The dashboard shows "sender, audience and revision" for a
   note. `PilotNote` has no revision field; I show `PilotNoteResult.contextRevision`
   on the publication receipt and the author/audience on the row. If you intend
   a per-note revision to be readable later, it needs a field on `PilotNote`.
2. **Device revocation scope.** `GET /pilot/v1/devices` says a PM sees all
   devices in projects they may administer, and §2 says a PM may revoke within
   their own project. The dashboard offers Revoke on every row it is shown and
   surfaces a refusal; confirm that a PM revoking another member's device in
   their own project is intended, since the prompt I was given says a PM must
   not automatically have authority over unrelated users' devices.

## 6. Status

Implemented and passing `tsc --noEmit`, `oxlint --deny-warnings` and 96 vitest
tests: sign-in, hierarchy, knowledge graph and replacement import with impact
preview, context inspector, files and notes, proposals with review history and
stale-review blocking, device pairing preview/approve/revoke, audit log and
observed session activity, Product Admin setup.

**Not yet verified against a running server.** `apps/server/src/pilot` was not
implemented at the commits I could read. Tell me when there is a commit and a
Postgres runtime to point at and I will run the browser journey.
