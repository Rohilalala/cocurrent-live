# Host a new server — copy-paste operator prompt

For the person standing up a **new** Cocurrent server. If you are joining a
server someone else runs, use [START-HERE-PROMPT.md](START-HERE-PROMPT.md)
instead.

This brings up the shipped Docker product stack: the pilot server plus its own
PostgreSQL, on **loopback only**. Putting it on a LAN or the internet is a
separate decision this does not make.

---

You are bringing up a **new Cocurrent server** on this machine using the
repository's existing Docker stack. Do not modify application code, Dockerfiles,
Compose files or migrations. Do not write one-off helper scripts: everything
needed ships in the repository.

Source of truth: https://github.com/Rohilalala/cocurrent-live

Two host runbooks already exist and are authoritative for their platform:

- Windows + Docker Desktop, pure PowerShell:
  `docs/demo-platform/WINDOWS-DOCKER-RUNBOOK.md`
- macOS/Linux native (no Docker) and everything from account setup onward:
  `docs/demo-platform/RUNBOOK.md`

Follow the matching one, and use the notes below where they add something.

## Rules you must not break

- **Preserve everything already on this machine.** Use a distinct Compose project
  name so containers, networks and volumes live in their own namespace. Never
  `docker system prune`, never `docker compose down -v` on a stack you did not
  create in this session, never stop or remove a container you did not start.
- **Never print a password**, never accept one as an argument or an environment
  variable, never paste one into this chat or a log.
- **Never publish the database.** The Compose file deliberately gives PostgreSQL
  no `ports`.
- **Never widen the pilot's published port** past `127.0.0.1:`.
- Report exactly what commands printed. A container that is `Up` is not a
  service that answers.

## Step 1 — Detect Docker readiness and platform

```bash
docker version
docker compose version
docker info --format '{{.OSType}}/{{.Architecture}}'
```

`OSType` must be `linux`. On Windows, Docker Desktop must be set to **Linux
containers**; a Windows-containers daemon cannot run this image. Report the
architecture — the image builds for the host's own platform.

Check the port is free before anything else:

```bash
lsof -nP -iTCP:4325 -sTCP:LISTEN            # macOS/Linux — no output means free
```
```powershell
Get-NetTCPConnection -State Listen -LocalPort 4325 -ErrorAction SilentlyContinue
```

If something already listens there, pick another port and change **both** sides
of the published mapping consistently, or stop and ask me.

Also list what is already running, so you can prove later that you disturbed
nothing:

```bash
docker ps -a --format '{{.Names}}\t{{.Status}}'
docker volume ls
```

## Step 2 — Isolated checkout

```bash
git clone https://github.com/Rohilalala/cocurrent-live.git ~/cocurrent-server
cd ~/cocurrent-server
git rev-parse HEAD      # record the exact revision you are deploying
```

On Windows, do **not** set `core.autocrlf=true` for this repository.
`.gitattributes` declares `* text=auto eol=lf`, which keeps
`infra/docker-entrypoint.sh` with LF endings; a CRLF checkout of that file
produces a container that exits immediately with an unreadable-interpreter error.
Verify per the Windows runbook §1.

## Step 3 — The PostgreSQL password, through the shipped secret mechanism

The password lives in one gitignored host file, `infra/secrets/postgres_password`.
It never enters an image layer, `docker compose config` or `docker inspect` — the
container's entrypoint reads it at start and assembles the connection URL itself.

macOS/Linux — read it without echo and without a shell-history trace:

```bash
mkdir -p infra/secrets
umask 077
read -rs -p 'New PostgreSQL password: ' PW && printf '%s' "$PW" > infra/secrets/postgres_password
unset PW
wc -c < infra/secrets/postgres_password     # byte count only, never the value
```

Windows PowerShell — use the runbook's `[IO.File]::WriteAllText` form. Do not use
`Set-Content` or `>`: both append a CRLF and may add a UTF-8 BOM, and either
becomes part of the password.

This password is fixed the moment PostgreSQL first initialises its data volume.
Changing the file later does not change the database password — see the Windows
runbook §9 for the two-sided procedure.

## Step 4 — Review the resolved configuration, then start

```bash
docker compose -p cocurrent-pilot -f infra/compose.product.yaml config
```

Before continuing, confirm in that output:

- `postgres_password` shows a **file path**, never a value;
- the pilot's port entry reads `host_ip: 127.0.0.1`, `published: "4325"`;
- `postgres` has no `ports` at all.

```bash
docker compose -p cocurrent-pilot -f infra/compose.product.yaml up -d --build
docker compose -p cocurrent-pilot -f infra/compose.product.yaml ps
docker compose -p cocurrent-pilot -f infra/compose.product.yaml logs pilot
```

Wait until both services report `(healthy)`. The pilot does not start until
PostgreSQL is healthy and applies outstanding migrations on start. A healthy
first start ends with `pilot API on http://0.0.0.0:4325/pilot/v1` — that
`0.0.0.0` is the bind **inside** the container; the host side stays loopback-only,
which the next step proves.

Storage is two private named volumes in this project's namespace,
`cocurrent-pilot_dbdata` and `cocurrent-pilot_uploads`. They survive `down`; only
`down -v` destroys them.

## Step 5 — Verify

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4325/healthz     # 200
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4325/            # 200
curl -sS http://127.0.0.1:4325/pilot/v1/auth/me                            # 401 envelope

# loopback binding: exactly one 127.0.0.1 listener, and nothing else
lsof -nP -iTCP:4325 -sTCP:LISTEN

# database isolation: this must print nothing
docker port "$(docker compose -p cocurrent-pilot -f infra/compose.product.yaml ps -q postgres)"

# migrations actually landed
docker compose -p cocurrent-pilot -f infra/compose.product.yaml \
  exec -T postgres psql -U cocurrent -d cocurrent \
  -c "SELECT version, filename FROM cocurrent_migrations ORDER BY version;"
```

The `401` must carry the pilot error envelope
(`{"ok":false,"error":{"code":"UNAUTHENTICATED",...}}`). That proves `/pilot/v1`
is mounted, which a `404` would disprove.

Finally, re-run the Step 1 inventory and confirm no pre-existing container,
volume or port changed.

## Step 6 — First Product Admin (interactive, and the only way in)

**`docker compose exec` bypasses the image's ENTRYPOINT**, and the entrypoint is
what assembles `COCURRENT_DATABASE_URL` from the secret file. Every one-off
command must name it explicitly, or it fails with `COCURRENT_DATABASE_URL is
required`:

```bash
docker compose -p cocurrent-pilot -f infra/compose.product.yaml \
  exec -e TERM=dumb pilot /usr/local/bin/cocurrent-entrypoint \
  node apps/server/dist/pilot-bootstrap-cli.js
```

`-e TERM=dumb` is deliberate. The bootstrap reads the password without echo
through a readline interface in terminal mode; under `TERM=xterm` the prompt text
can be redrawn away and the questions appear to vanish. `TERM=dumb` was the
workaround verified on the deployed stack.

It prompts for a username, a display name, and the password twice, refuses to run
non-interactively, and stores only a scrypt hash. Re-running it once an admin
exists is a no-op. **I type the password. You never see it, ask for it or record
it.**

The same entrypoint rule applies to every other one-off, e.g.
`… exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/migrate-cli.js`.

## Step 7 — Provision the project, with the real schemas

Open `http://127.0.0.1:4325/` and sign in as the bootstrap admin, or use the API
with a cookie jar. Every browser mutation needs the `Origin` header; without it
the server answers `FORBIDDEN` by design.

```bash
BASE=http://127.0.0.1:4325

curl -sc /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"username":"<admin>","password":"<typed, never stored>"}' \
  "$BASE/pilot/v1/auth/login"

curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"name":"Acme"}' "$BASE/pilot/v1/organizations"

curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"organizationId":"<org-id>","name":"Checkout"}' "$BASE/pilot/v1/projects"

# users: username, displayName, password all required; isProductAdmin defaults false
curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"username":"<name>","displayName":"<Name>","password":"<typed>"}' \
  "$BASE/pilot/v1/users"

# membership: authority is exactly "pm" or "member"; taskRole is required
curl -sb /tmp/pilot.jar -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"userId":"<user-id>","authority":"member","taskRole":"backend"}' \
  "$BASE/pilot/v1/projects/<project-id>/members"
```

Do not create a password on a command line where I can avoid it — prefer the
dashboard for account creation, and never echo one back.

Knowledge import: the first import for a project sends
`expectedKnowledgeRevision: 0` and **replaces** the document in full.
`POST .../knowledge/validate` shows the replacement impact, including removals,
without writing anything. A labelled example is at
`docs/demo-platform/examples/knowledge-import.example.json`.

## Step 8 — Device approval

A connector pairing request produces a short `XXXX-XXXX` code. A signed-in
project member previews and approves it at `/devices/pair` in the dashboard, or
with `POST /pilot/v1/device-pairings/preview` then `/approve`, body
`{"userCode":"XXXX-XXXX"}`, from their own signed-in session with the `Origin`
header. The browser never receives a credential — the connector claims it on its
next poll, exactly once.

There is no private helper script for this. Do not refer to one.

## Step 9 — The connection summary to hand participants

Non-secret, and everything they need:

- **Endpoint and network requirement.** The pilot publishes on `127.0.0.1:4325`
  of this host only. A participant on another machine reaches it with an SSH
  local forward, so they need SSH access to this host (or over your tailnet) and
  the exact command shape:
  `ssh -N -L 127.0.0.1:4325:127.0.0.1:4325 <user>@<host>`. The connector refuses
  any origin that is not a literal loopback address, so this is not optional.
- **The project UUID.**
- **The approval procedure** — who approves devices, and how to reach them while
  their `pair` command is polling.
- **Their account**, if they need the dashboard: username and the fact that a
  project admin set their authority and task role.

Never include the database password, a device credential, a pairing code or a
`pollSecret` in that summary.

## Known issues in deployed versions — confirm which apply to your revision

Check each against the revision you actually deployed. **Do not patch the
implementation in this task**; document what you hit.

| Issue | Handling |
|---|---|
| `docker compose exec` bypasses ENTRYPOINT | name `/usr/local/bin/cocurrent-entrypoint` in every one-off DB command (Step 6) |
| Bootstrap questions vanish under `TERM=xterm` | add `-e TERM=dumb` to the exec (Step 6) |
| A trailing bare `--no-browser` is parsed as a flag expecting a value and ignored | use `COCURRENT_PILOT_NO_BROWSER=1` |
| A claimed pairing is not a pending approval | check the saved credential first; do not approve twice or discard a valid binding |
| A missing tunnel is not a reason to re-pair | the binding is fine; restart the forward |
| Claude Code launched outside the configured workspace loads no MCP server and no hooks | start it in the bound workspace |
| Windows-native and WSL are separate environments | build, pair and run the client all on the same side |

## Day-to-day and teardown

```bash
C="-p cocurrent-pilot -f infra/compose.product.yaml"
docker compose $C ps
docker compose $C logs -f pilot
docker compose $C restart pilot
docker compose $C stop        # keep everything
docker compose $C down        # remove containers, keep the volumes
```

`docker compose $C down -v` **destroys the database and every upload** and is
irreversible. Never run it without my explicit instruction in the same session,
and take a backup first — the Windows runbook §8 has the `pg_dump` and volume
`tar` commands, which work the same on macOS/Linux with shell quoting.

## Finish with

- The revision you deployed and the Compose project name.
- The verification outputs from Step 5, including the loopback-only listener and
  the empty `docker port` for PostgreSQL.
- Proof that no pre-existing container, volume or port changed.
- The Step 9 summary, ready to send.
- Any remaining human action.
