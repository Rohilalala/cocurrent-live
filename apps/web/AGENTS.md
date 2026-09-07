# Purpose
Owns `apps/web`: the browser dashboard for the `/pilot/v1` demo platform — sign-in, the organization/project/membership hierarchy, project knowledge, the context inspector, files and notes, proposals, device pairing, and observed activity. It is a client of Aditya 1's frozen contract and holds no product rule of its own.

# Ownership
Aditya 2. Aditya 1 owns `apps/server`, migrations, context selection, root manifests, the lockfile and `packages/contracts`. Aditya 3 owns the local connector. Send contract-change requests to Aditya 1 (see `coordination/reports/aditya-2/`); never edit `packages/contracts/src/pilot.ts`.

Read the root `AGENTS.md` and `docs/demo-platform/API-CONTRACT.md` before editing. The contract is the authority on route names, field names, error codes and selection semantics; this directory imports the types and does not restate them.

# Run / test
No build step and no dependencies. Serve this directory statically:
`python3 -m http.server 8916 --bind 127.0.0.1` from here, or let the Fastify service serve it via `COCURRENT_PILOT_WEB_DIR` (the supported path — the API is same-origin).
Typecheck: `./node_modules/.bin/tsc -p apps/web --noEmit` from the repository root.
Lint: `./node_modules/.bin/oxlint --deny-warnings apps/web` from the repository root.
Tests: `./node_modules/.bin/vitest run apps/web/test` from the repository root.
Format: `./node_modules/.bin/prettier --write "apps/web/**/*.{js,css,html,json}"`.
Node must be the pinned 24.x; `node --version` first.
This directory has no `package.json` on purpose, so it adds no workspace importer and no lockfile entry. Adding one is a root-manifest change and belongs to Aditya 1. `tsconfig.json` maps `@cocurrent/contracts` to `packages/contracts/src/pilot.ts` for types only — nothing is imported from it at runtime, because a browser cannot load TypeScript and this app has no bundler.

# Debug
Everything on screen is a server response. If a screen is empty, read the error panel: it prints the server's own `code`, `message` and `requestId`.
A refused mutation is rendered where it happened and changes nothing else; if you see an optimistic success anywhere, that is a bug.
The meta CSP in `index.html` is `connect-src 'self'` — same origin only. Serving the dashboard from a different origin than `/pilot/v1` will fail every request, and the server's `Origin` check would refuse the mutations anyway.

# Landmines
Never store a credential. The browser session is an HttpOnly cookie this code cannot read; the connector's `pollSecret` and a device bearer credential must never be sent to, received by or rendered in this app. `deviceCredential` on an approval is always `null`.
Never reimplement server rules. Context selection, task-role normalisation and knowledge validation each have exactly one runtime implementation, on the server. Call `POST .../knowledge/validate` rather than validating a document here.
Never show a revision number, a saved id or a success state that a server response did not contain.
Keep the four vocabularies apart: an accepted proposal is not published; published pilot knowledge is not approved verification state; a context bundle prepared for a session is not the member's current context; and observed session recency (`recent`/`earlier`/`none`/`ended`) is not a process state — never render it as "online", "idle" or "offline".
Uploader and sharing actor are different people with different authorities. Show both, and never imply a PM can read private uploads.
A knowledge import REPLACES the whole document. Say so before publishing, and author replacements from `GET .../knowledge/full`, never from the role-filtered read.
On `CONFLICT`, stop and require a fresh human review. Never resubmit against a newer revision.
`src/views/*`, `src/data/fixtures.js` and `src/data/source.js` are the earlier Gate-1 read-only companion surface. They are preserved deliberately and are not routed by the dashboard.

# Last updated
2026-09-07
