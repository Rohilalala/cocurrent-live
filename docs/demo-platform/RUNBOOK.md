# Pilot quickstart and operator runbook

Everything needed to bring up the API, the dashboard, the first admin, a paired
device and an ordinary `claude` session on one machine. Loopback only.

This is a **local** bring-up. It does not deploy, and nothing here should be run
against a live service without an explicit deployment decision.

For a Docker bring-up on the Windows host, use
[WINDOWS-DOCKER-RUNBOOK.md](WINDOWS-DOCKER-RUNBOOK.md) instead: it packages the
same entry point in a container and is pure PowerShell, never a WSL shell.
Sections 6 onward here apply unchanged once it is up.

It starts the **pilot** only. The approved-verification demo (`/demo/*`) is a
separate system needing its own preparation, an explicit human approval record,
its own database and a container runtime — see §5.1 and
[../../demo/README.md](../../demo/README.md).

## 0. Working directory and prerequisites

Every command below runs from the **repository root** — the directory holding
`package.json` and `pnpm-workspace.yaml` — unless it says otherwise. `$PWD`
in the examples means that root.

```
git clone https://github.com/Rohilalala/cocurrent-live.git
cd cocurrent-live
```

* Node **24.20.0** exactly. Pin it for the whole session, and print the version
  as the first line of any evidence run:

  ```
  export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
  node --version    # must print v24.20.0
  ```

* pnpm 10.11.0 (via corepack), and a PostgreSQL 16 database.

## 1. Database

Any empty Postgres will do. A dedicated container keeps it away from every
other agent's database:

```
docker run -d --name cc-pilot-pg \
  -e POSTGRES_PASSWORD=pilot -e POSTGRES_USER=pilot -e POSTGRES_DB=pilot \
  -p 127.0.0.1:15451:5432 postgres:16-alpine
docker exec cc-pilot-pg pg_isready -U pilot
```

## 2. Build

```
corepack pnpm install
corepack pnpm --filter @cocurrent/contracts build
corepack pnpm --filter @cocurrent/server build
corepack pnpm --filter @cocurrent/dashboard build   # the dashboard, into apps/dashboard/dist
```

## 3. Migrate

Migrations are forward-only and checksum-verified. `0005_pilot.sql` adds the
`pilot_` tables and `0006_pilot_proposals.sql` adds the proposal tables; neither
touches 0001-0004, and an applied file is never edited.

`pilot-serve-cli.js` and `demo-cli.js` both migrate on start, so this step is
only needed to migrate without starting a server.

Upgrading past `0020_capture_blocked.sql`: deploy the server first, then upgrade
every companion, then the connectors. A room with an older companion (one that
sends no `captureHead`) is protected only by the older, weaker rules: with the
uat companion a room can pass, and finish can succeed, on older work after a
refusal. Only a current companion is covered by the delivered check. Older
connectors keep working against the new server: they validate `status` against the schema they shipped with, so the
server leaves out `companion.captureBlocked` and reports a `capture_blocked`
exclusion as `no_snapshot` (still excluded, still incomplete) unless the
request carries `cocurrent-features: capture-blocked`, which new connectors
send. The other order breaks: an older server refuses a heartbeat that carries
`captureBlocked`, `captureHead` or `captureOrder` (unknown fields); the companion logs
`heartbeat_refused`, keeps the fields and uploads nothing until a heartbeat is accepted, so its
participant reads as absent until the server is upgraded. The migration is forward-only; its manual rollback is written in the
file.

```
COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilot \
  node apps/server/dist/migrate-cli.js
```

## 4. Create the first Product Admin

Interactive only. The password is read from the TTY without echo, is never
accepted as an argument or environment variable, and is stored only as a scrypt
hash. Re-running it after an admin exists is a no-op.

```
COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilot \
  node apps/server/dist/pilot-bootstrap-cli.js
```

It prompts for username, display name, and the password twice. **Do not paste a
password into a chat, a log, a report or a shell history.**

## 5. Run the service

**Supported entry point for the pilot: `pilot-serve-cli.js`.** It serves
`/pilot/v1` plus the dashboard on one loopback origin and needs nothing else.
No scratch launcher is required, and none should be written.

```
export COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilot
export COCURRENT_PILOT_ENABLED=1
export COCURRENT_PILOT_DATA_DIR="$HOME/cocurrent-pilot-data"   # absolute, private
export COCURRENT_PILOT_WEB_DIR="$PWD/apps/dashboard/dist"      # absolute
export COCURRENT_PILOT_PORT=4325                               # pick a free port
node apps/server/dist/pilot-serve-cli.js
```

It migrates on start and prints the API and dashboard URLs. Check the port is
free first; pick another if it is taken:

```
lsof -nP -iTCP:4325 -sTCP:LISTEN
```

### 5.1 With the demo verification endpoints on the same port

Use `demo-cli.js` only when `/demo/context`, `/demo/status` and `/demo/events`
are wanted alongside the pilot. It additionally needs `COCURRENT_DEMO_CONFIG`, a
trusted bootstrap naming an approved graph, ref and profile with recorded
digests. Do not invent one to make the dashboard testable — that would fabricate
approval state. Without such a config, use `pilot-serve-cli.js`.

Building that bootstrap, the lead approval record, its dedicated database and
its container runtime is a separate procedure: [../../demo/README.md](../../demo/README.md).

```
export COCURRENT_DEMO_CONFIG=/absolute/path/to/demo-config.json
export COCURRENT_PILOT_ENABLED=1        # required, or demo-cli serves /demo/* only
export COCURRENT_PILOT_DATA_DIR=...
export COCURRENT_PILOT_WEB_DIR=...
node apps/server/dist/demo-cli.js
```

The pilot surface is opt-in in both entry points: without
`COCURRENT_PILOT_ENABLED=1` neither mounts `/pilot/v1`, so upgrading the binary
alone adds no routes to an existing deployment.

### 5.2 Configuration

Configuration is read from the **process environment only**. Nothing here loads
`dotenv`, so a `.env` file has no effect and none is shipped — export the
variables, or put them in front of the command. The complete list, including the
demo and connector variables, is in [../CONFIGURATION.md](../CONFIGURATION.md).

| variable | default | meaning |
|---|---|---|
| `COCURRENT_PILOT_ENABLED` | `0` | mount `/pilot/v1`; off means the routes do not exist |
| `COCURRENT_PILOT_DATA_DIR` | — | **absolute** private path for uploaded bytes; never a source worktree |
| `COCURRENT_PILOT_WEB_DIR` | — | absolute path to `apps/dashboard/dist`; unset means the dashboard is not served |
| `COCURRENT_PILOT_PORT` | `4319` | `pilot-serve-cli.js` only; `demo-cli.js` uses its config's `port` |
| `COCURRENT_PILOT_HOST` | `127.0.0.1` | `pilot-serve-cli.js` only; an allow list of exactly `127.0.0.1` and `0.0.0.0`, anything else exits 2. Only the container image sets `0.0.0.0` |
| `COCURRENT_PILOT_SECURE_COOKIES` | `0` | force `Secure` on the session cookie (set it behind HTTPS) |
| `COCURRENT_PILOT_ALLOWED_ORIGINS` | own origin | extra CSRF-allowed origins, comma separated |
| `COCURRENT_PILOT_SESSION_TTL_HOURS` | `12` | browser session lifetime |

The dashboard is `apps/dashboard`, a Vite build served from its `dist/`
directory; build it first (§2). The server's static handler
(`apps/server/src/pilot/static.ts`) sends the Content-Security-Policy header,
including `connect-src 'self'` and `form-action 'self'`. *Historical
(2026-10-06):* this paragraph used to describe `apps/web`, plain ES modules with
no build step and a meta CSP; `apps/dashboard` replaced it.

## 6. Sign in

Open the service origin in a browser and sign in with the bootstrap admin.
Then, as Product Admin: create an organization, a project, users, and
memberships with a task role each.

`curl` equivalents, keeping the cookie in a jar:

```
BASE=http://127.0.0.1:4325     # whichever port you started on
curl -sc /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"username":"<admin>","password":"<typed, not stored>"}' \
  "$BASE/pilot/v1/auth/login"

curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"name":"Acme"}' "$BASE/pilot/v1/organizations"

curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"organizationId":"<org-id>","name":"Checkout"}' "$BASE/pilot/v1/projects"

curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"userId":"<user-id>","authority":"member","taskRole":"backend"}' \
  "$BASE/pilot/v1/projects/<project-id>/members"
```

Every browser mutation needs the `Origin` header. Without it the server answers
`FORBIDDEN`, by design.

## 7. Publish knowledge

The first import for a project sends `expectedKnowledgeRevision: 0`. An import
**replaces** the current document in full and preserves earlier revisions.

```
curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d @- "$BASE/pilot/v1/projects/<project-id>/knowledge/import" <<'JSON'
{ "expectedKnowledgeRevision": 0,
  "document": { "schemaVersion": "1", "title": "...", "nodes": [], "edges": [] } }
JSON
```

A labelled example document is at
`docs/demo-platform/examples/knowledge-import.example.json`. Validate without
writing anything first via `POST .../knowledge/validate`, which returns the
replacement impact including removals.

## 8. Pair a device

1. The connector requests a pairing (no credential needed):

   ```
   curl -s -H 'content-type: application/json' \
     -d '{"deviceName":"laptop","projectId":"<project-id>"}' \
     "$BASE/pilot/v1/device-pairings"
   ```

   It returns `pairingId`, a human `userCode` (`XXXX-XXXX`), a `pollSecret` and
   a 10-minute expiry. **The `pollSecret` stays in the connector's private
   storage. Never print it, never show it in the dashboard, never let a model
   see it.**

2. The connector polls:

   ```
   curl -s -H "x-cocurrent-pairing-secret: <pollSecret>" \
     "$BASE/pilot/v1/device-pairings/<pairingId>"
   ```

3. A signed-in member of that project previews the code, sees the device name
   and project, and approves it with a signed-in browser session:
   `POST /pilot/v1/device-pairings/preview`, then
   `POST /pilot/v1/device-pairings/approve` (API-CONTRACT.md §4.1). The
   dashboard has no pairing page: `/devices/pair`, the `verificationPath` the
   server returns and the connector opens, is not a dashboard route. The device
   acts as whoever approved it. The browser never receives a credential.

4. The connector's next poll returns `state: "claimed"` with a
   `deviceCredential`, **once**. Store it privately; every later poll returns
   null. Use it as `Authorization: Bearer <credential>`.

5. Revoke one device with `POST /pilot/v1/devices/<id>/revoke`; the
   dashboard's Operator page revokes every device of a user at once. The device
   fails its **next** request.

### 8.1 Then: an ordinary `claude` session

Pairing and installation are done with the connector CLI, from the employee's
own workspace — not from this repository's root:

```
cd <the employee's project workspace>
node <repo>/packages/adapters/dist/pilot-cli.js pair --project <projectId> --origin $BASE
node <repo>/packages/adapters/dist/pilot-cli.js install
node <repo>/packages/adapters/dist/pilot-cli.js smoke --workspace $PWD   # expect RESULT: PASS
```

`install` writes only inside that workspace: hooks in
`.claude/settings.local.json`, the `/co-current` skill in `.claude/skills/`, the
MCP server in `.mcp.json`. Existing entries are preserved and a timestamped
backup is written. Then:

```
claude
```

with no extra flags. The Cocurrent context block appears before the first
answer. Command reference and the full rehearsal:
[CLIENT-CONNECTOR.md](CLIENT-CONNECTOR.md).

## 9. Device operation

```
curl -s -H "authorization: Bearer $CRED" "$BASE/pilot/v1/device/me"
curl -s -H "authorization: Bearer $CRED" "$BASE/pilot/v1/context/current"
curl -s -H "authorization: Bearer $CRED" \
  "$BASE/pilot/v1/context/current?knownBundleHash=<hash>"   # unchanged:true

curl -s -H "authorization: Bearer $CRED" -H 'content-type: application/json' \
  -d '{"sessionKey":"s1","event":"session.started","client":"claude-code"}' \
  "$BASE/pilot/v1/sessions/events"

curl -s -H "authorization: Bearer $CRED" -H 'content-type: application/json' \
  -d '{"sessionKey":"s1","event":"context.prepared","bundleHash":"<hash>"}' \
  "$BASE/pilot/v1/sessions/events"
```

Never send a session cookie together with a device credential: the request is
refused as mixed credentials rather than resolved to one of them.

## 10. Checks

```
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
corepack pnpm --filter @cocurrent/contracts test          # 364 tests
corepack pnpm --filter @cocurrent/server test             # 145 unit tests
COCURRENT_TEST_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15451/pilot \
  corepack pnpm --filter @cocurrent/server test:integration   # 147 tests, 6 files
corepack pnpm lint
```

`COCURRENT_TEST_DATABASE_URL` must point at a **dedicated, empty** database: the
integration suites apply migrations and reset schema. Without it the integration
project reports the missing prerequisite instead of passing.

`pnpm format:check` fails on 108 files at the integration baseline `4458182`
as well — it is a pre-existing repository condition, not a result of this work.

## 11. Troubleshooting

| symptom | cause |
|---|---|
| every mutation answers `FORBIDDEN` | missing or mismatched `Origin`; use `credentials: "same-origin"` and let the browser set it |
| login succeeds but `/auth/me` is 401 | the cookie was not stored; check `Secure` is not set on plain loopback HTTP |
| dashboard loads, all fetches fail silently | the meta CSP in `index.html` still has `connect-src 'none'` |
| `context.prepared` is 400 | the `bundleHash` was never issued to this device; fetch `/context/current` first |
| device requests are 401 after a role change | the membership was removed, or the device was revoked; both take effect on the next request |
| upload answers 415 | content type outside `text/plain`, `text/markdown`, `application/json` |
| import answers 409 | `expectedKnowledgeRevision` is stale; re-read `/knowledge/full` and rebuild |

Last updated: 2026-09-07
