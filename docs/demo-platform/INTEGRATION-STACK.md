# Isolated integration stack

For Aditya 2, 3 and 4 to test against the real backend. Loopback only, its own
database, its own port, its own data directory. **It does not touch the running
demo server on 4317 and does not deploy anything.**

Integration branch: `codex/aditya-1-demo-platform`.

## 0a. Proposals are live

`/pilot/v1/projects/:projectId/proposals` and its `review` and `publish`
routes are implemented as of `917fd9c` and served by this stack. A request for
an unknown project now answers the pilot `NOT_FOUND` envelope rather than
Fastify's route-not-found, which is the distinction the dashboard's
`NOT_DEPLOYED` handling keys on.

## 1. Why a separate entrypoint

`apps/server/dist/pilot-serve-cli.js` serves `/pilot/v1` plus the static
dashboard and nothing else.

`demo-cli.js` is the other entrypoint and it is **not** the one to use here: it
requires a trusted bootstrap naming an approved graph, ref and profile with
recorded digests, and no such config exists for a scratch database. Inventing
one to make a dashboard testable would fabricate approval state. `pilot-serve`
has no verification runtime at all, so it cannot.

Use `demo-cli.js` when `/demo/context`, `/demo/status` and `/demo/events` are
wanted on the same port; the pilot seam works there identically.

## 2. Pin the runtime

```
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
node --version    # must print v24.20.0
```

Anything produced on another Node version is not evidence — `pnpm` refuses with
`ERR_PNPM_UNSUPPORTED_ENGINE`, but a bare `node script.mjs` will not.

## 3. Database

Your own container. Do not point at another agent's Postgres.

```
docker run -d --name cc-pilot-pg \
  -e POSTGRES_PASSWORD=pilot -e POSTGRES_USER=pilot -e POSTGRES_DB=pilot \
  -p 127.0.0.1:15451:5432 postgres:16-alpine
docker exec cc-pilot-pg pg_isready -U pilot
```

Use a database that the integration suites have **not** run against. Those
suites deliberately apply and then remove a synthetic `0006_appended.sql`, which
leaves a ledger row the real migrator correctly refuses as non-append-only. If
you hit `migration history is not append-only`, create a fresh database:

```
docker exec cc-pilot-pg psql -U pilot -d postgres -c "CREATE DATABASE pilotrun;"
```

## 4. Build

```
cd <this worktree>
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

## 5. Run

```
export COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilotrun
export COCURRENT_PILOT_ENABLED=1
export COCURRENT_PILOT_DATA_DIR="$HOME/cocurrent-pilot-data"     # absolute, private, mode 0700
export COCURRENT_PILOT_WEB_DIR="$PWD/apps/web"                   # absolute
export COCURRENT_PILOT_PORT=4325
node apps/server/dist/pilot-serve-cli.js
```

It migrates on start and prints:

```
pilot API on http://127.0.0.1:4325/pilot/v1
dashboard on http://127.0.0.1:4325/
```

**Pick a free port.** 4317 is the running demo server and 4319 was already taken
by another agent's process on this machine. Check first:

```
lsof -nP -iTCP:4325 -sTCP:LISTEN
```

`apps/web` is served **directly from the source directory**. There is no build
step, no bundler and no copy: edit a file and reload the browser.

## 6. First admin

Interactive, no echo, refuses to run non-interactively:

```
COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilotrun \
  node apps/server/dist/pilot-bootstrap-cli.js
```

Then sign in at `http://127.0.0.1:4325/` and create an organization, a project,
users and memberships.

## 7. Verified working on this stack

Measured against the running service on 2026-09-07, not asserted:

| probe | result |
|---|---|
| `GET /healthz` | 200 |
| `GET /` | 200 `text/html` (the dashboard) |
| `GET /src/main.js` | 200 `text/javascript` |
| `GET /styles/app.css` | 200 `text/css` |
| `GET /pilot/v1/auth/me` unauthenticated | 401 `UNAUTHENTICATED`, pilot envelope |
| `POST /pilot/v1/auth/login` with cookie jar | 200, `Set-Cookie` stored, `isProductAdmin: true` |
| `GET /pilot/v1/auth/me` with cookie | 200 |
| `POST /pilot/v1/organizations` without `Origin` | 403 `FORBIDDEN` |
| `POST /pilot/v1/organizations` with `Origin` | 200, created |
| CSP response header | `connect-src 'self'`, `frame-ancestors 'none'` |
| `/../../../../etc/passwd`, percent-encoded and via `/styles/` | index.html, never a file outside the root |

## 8. Dashboard notes for Aditya 2

* The server sets the full CSP as a response **header**, including
  `frame-ancestors 'none'` which a meta tag cannot express. Your meta CSP still
  applies and the two intersect, so it must allow `connect-src 'self'` and
  `form-action 'self'`.
* Use `credentials: "same-origin"` on every fetch. Same origin means the browser
  sends `Origin` automatically, which is what satisfies the CSRF check.
* Server-side knowledge validation is the right call for a static UI:
  `POST .../knowledge/validate` writes nothing and returns `problems` plus the
  replacement `impact`, including removals and per-role before/after counts.
* No per-note revision field is being added. Use the `contextRevision` returned
  by the mutation itself and the project's current revision, labelled
  accurately — "published at revision N" versus "project is now at revision M".
* PM device revocation within their own project stays allowed, per the contract.
* Only `.html .js .mjs .css .json .svg .png .ico .woff2` are served. The SPA
  fallback applies to extensionless paths only, so a missing `.js` 404s rather
  than silently returning HTML.

## 9. Connector notes for Aditya 3

* `packages/adapters` builds and its 165 tests pass in the merged tree.
* Two of your test helpers were hoisted out of their `describe` blocks to clear
  `oxlint --deny-warnings` (`snapshot` in `pilot-commands.test.ts`, `draft` in
  `pilot-connector.test.ts`). Behaviour is unchanged; all 165 still pass, and
  the hoists survived the 21e2d01 cherry-pick.
* Point the connector at `http://127.0.0.1:4325`. Pair through the dashboard;
  the `pollSecret` never leaves your process.

## 10. Checks run on the merged tree

```
corepack pnpm build                                    # all 5 packages
corepack pnpm test                                     # 947 unit tests
vitest run --root apps/web                             # 96 dashboard tests
COCURRENT_TEST_DATABASE_URL=... pnpm --filter @cocurrent/server test:integration
                                                       # 157 tests, 7 files
corepack pnpm lint                                     # exit 0
```

`pnpm format:check` fails on 108 files. That is pre-existing at the integration
baseline `4458182` and is not caused by this work.

Last updated: 2026-09-07
