# Windows Docker deployment runbook

Brings the pilot product stack up on a Windows host with Docker Desktop.

**Every command here runs in Windows PowerShell.** None of them requires a WSL
shell, and you never need to type `wsl`. Docker Desktop may use the WSL2 backend
internally — that is Docker's own plumbing, not something you drive.

This is a **local, loopback-only** deployment: the pilot is published on
`127.0.0.1:4325` and on nothing else. Putting it on the LAN or the internet is a
separate decision that this runbook does not make.

Placeholders are written `<LIKE-THIS>`. Never paste a real password into a chat,
a report, a log, a commit or a model prompt.

## 0. Prerequisites

* Windows 10/11 with virtualization enabled.
* **Docker Desktop** running, set to **Linux containers**. Check it answers:

  ```powershell
  docker version
  docker compose version
  ```

* **Git for Windows**, to obtain the repository.
* 16 GB RAM recommended; the stack requests 1 GB for PostgreSQL and 512 MB for
  the pilot.
* Free TCP port 4325 on the loopback interface:

  ```powershell
  Get-NetTCPConnection -State Listen -LocalPort 4325 -ErrorAction SilentlyContinue
  ```

  No output means the port is free.

## 1. Get the source

```powershell
cd <PARENT-FOLDER>
git clone <REPOSITORY-URL> cocurrent
cd .\cocurrent
git checkout <BRANCH-OR-TAG>
```

Do not set `core.autocrlf` to `true` for this repository. `.gitattributes`
declares `* text=auto eol=lf`, which keeps `infra/docker-entrypoint.sh` with LF
endings; a CRLF checkout of that file produces a container that exits
immediately with an unreadable interpreter error.

Verify before building:

```powershell
git config --get core.autocrlf
(Get-Content -Raw .\infra\docker-entrypoint.sh) -match "`r`n"
```

The second command must print `False`.

## 2. Create the PostgreSQL password file

The password lives in one file on this machine. It is gitignored, it is never
copied into an image layer, and it does not appear in `docker compose config`
or in `docker inspect`. Any characters are safe — the container percent-encodes
the value before building a connection URL.

```powershell
New-Item -ItemType Directory -Force -Path .\infra\secrets | Out-Null

$secure = Read-Host -Prompt 'New PostgreSQL password' -AsSecureString
$plain  = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
            [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
[IO.File]::WriteAllText(
  (Join-Path $PWD 'infra\secrets\postgres_password'),
  $plain,
  (New-Object Text.UTF8Encoding $false))
Remove-Variable plain, secure
```

`[IO.File]::WriteAllText` is used deliberately: `Set-Content` and `>` append a
CRLF and may write a UTF-8 BOM, either of which becomes part of the password.

Confirm the file exists and has no trailing newline, without printing it:

```powershell
(Get-Item .\infra\secrets\postgres_password).Length      # byte count, > 0
```

This password is fixed at the moment PostgreSQL first initialises its data
volume. Changing the file later does **not** change the database password; see
§9.

## 3. Review the resolved configuration

```powershell
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml config
```

Read two things in the output before continuing:

* `postgres_password` shows a **file path**, never a value.
* the pilot's port entry reads `host_ip: 127.0.0.1`, `published: "4325"`.

## 4. Build and start

```powershell
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml up -d --build
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml ps
```

Wait until **both** services report `(healthy)`. The pilot does not start until
PostgreSQL is healthy, and it applies any outstanding migrations on start.

```powershell
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml logs pilot
```

A healthy first start ends with `pilot API on http://0.0.0.0:4325/pilot/v1`.
`0.0.0.0` there is the address **inside** the container; the host side is still
loopback-only, which §5 verifies.

## 5. Verify the deployment

```powershell
# liveness
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4325/healthz).StatusCode

# the dashboard
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4325/).StatusCode

# signed-out API answer: 401 with the pilot error envelope
try { Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4325/pilot/v1/auth/me }
catch { $_.Exception.Response.StatusCode.value__
        $_.ErrorDetails.Message }

# publication is loopback-only: this must print exactly one 127.0.0.1 row
Get-NetTCPConnection -State Listen -LocalPort 4325 |
  Select-Object LocalAddress, LocalPort

# and PostgreSQL must publish nothing at all
docker port (docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml ps -q postgres)
```

Expected: `200`, `200`, `401` with
`{"ok":false,"error":{"code":"UNAUTHENTICATED",...}}`, a single
`127.0.0.1` listener, and no output from the last command.

Confirm the migrations landed:

```powershell
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml `
  exec -T postgres psql -U cocurrent -d cocurrent `
  -c "SELECT version, filename FROM cocurrent_migrations ORDER BY version;"
```

## 6. Create the first Product Admin

Interactive, and the only way in. The password is read from the terminal without
echo; it is never accepted as an argument or an environment variable.

**`docker compose exec` bypasses the image's entrypoint**, and the entrypoint is
what assembles the database URL from the secret file. Every one-off command must
therefore name it. Without it the command fails with
`COCURRENT_DATABASE_URL is required`.

```powershell
docker compose -p cocurrent-pilot -f .\infra\compose.product.yaml `
  exec pilot /usr/local/bin/cocurrent-entrypoint `
  node apps/server/dist/pilot-bootstrap-cli.js
```

It prompts for a username, a display name, and the password twice. Re-running it
once an admin exists is a no-op.

Then open <http://127.0.0.1:4325/> and sign in. The rest of the product walk —
organizations, projects, memberships, knowledge import, device pairing — is in
[RUNBOOK.md](RUNBOOK.md) from §6 onward; only the bring-up differs on Windows.

## 7. Day-to-day operation

```powershell
$c = '-p','cocurrent-pilot','-f','.\infra\compose.product.yaml'

docker compose @c ps
docker compose @c logs -f pilot
docker compose @c restart pilot
docker compose @c stop
docker compose @c start
```

Both services carry `restart: unless-stopped`, so they come back after a reboot
or a Docker Desktop restart — unless you stopped them yourself.

To run a one-off server command, go through the entrypoint as in §6:

```powershell
docker compose @c exec pilot /usr/local/bin/cocurrent-entrypoint `
  node apps/server/dist/migrate-cli.js
```

## 8. Backup and restore

The database and the uploaded files are two private named volumes,
`cocurrent-pilot_dbdata` and `cocurrent-pilot_uploads`. They survive
`down`; only `down -v` destroys them.

```powershell
$c = '-p','cocurrent-pilot','-f','.\infra\compose.product.yaml'
New-Item -ItemType Directory -Force -Path .\backups | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# database
docker compose @c exec -T postgres pg_dump -U cocurrent -d cocurrent -Fc `
  > ".\backups\cocurrent-$stamp.dump"

# uploaded files
docker run --rm -v cocurrent-pilot_uploads:/data -v "${PWD}\backups:/backup" `
  alpine tar czf /backup/uploads-$stamp.tgz -C /data .
```

Take both together, before any upgrade. Restore into a **separate** project
name first and check it; never restore over the only copy.

## 9. Changing the PostgreSQL password

Editing `infra\secrets\postgres_password` alone breaks the stack: PostgreSQL
reads that file only when it first initialises its data volume, so afterwards
the pilot starts presenting a password the database no longer accepts. Change
both, in this order:

```powershell
$c = '-p','cocurrent-pilot','-f','.\infra\compose.product.yaml'

# 1. change it in the running database (you will be prompted; it is not echoed)
docker compose @c exec postgres psql -U cocurrent -d cocurrent `
  -c "\password cocurrent"

# 2. write the same value into the secret file, as in section 2
# 3. restart the pilot so the entrypoint re-reads it
docker compose @c restart pilot
```

## 10. Upgrading to a new revision

```powershell
$c = '-p','cocurrent-pilot','-f','.\infra\compose.product.yaml'

# back up first (section 8)
git fetch
git checkout <NEW-BRANCH-OR-TAG>
docker compose @c up -d --build
docker compose @c ps          # wait for healthy
```

Migrations are forward-only and are applied on start. Re-run the §5 checks.

## 11. Removing the deployment

```powershell
$c = '-p','cocurrent-pilot','-f','.\infra\compose.product.yaml'

docker compose @c down             # stop, keep the data
docker compose @c down -v          # DESTROYS the database and every upload
```

`down -v` is irreversible. Take a backup first.

## 12. Troubleshooting

| symptom | cause and fix |
|---|---|
| `exec /usr/local/bin/cocurrent-entrypoint: no such file or directory` | the entrypoint was checked out with CRLF endings; see §1, then rebuild with `--build` |
| pilot restarts in a loop, log says `COCURRENT_DATABASE_PASSWORD_FILE is not readable` | `infra\secrets\postgres_password` is missing, or its folder is not shared with Docker Desktop (Settings → Resources → File sharing) |
| pilot restarts in a loop, log says `the database password file is empty` | the file was written with zero bytes; redo §2 |
| pilot logs `password authentication failed for user "cocurrent"` | the secret file no longer matches the initialised volume; see §9 |
| `COCURRENT_DATABASE_URL is required` from a one-off command | `docker compose exec` was used without `/usr/local/bin/cocurrent-entrypoint`; see §6 |
| `COCURRENT_PILOT_HOST must be 127.0.0.1 (the default) or 0.0.0.0` | the bind address was overridden with something else; it is a two-value allow list on purpose |
| `Ports are not available: 127.0.0.1:4325` | something already listens on 4325; find it with `Get-NetTCPConnection -State Listen -LocalPort 4325` |
| the dashboard loads but every request fails | you reached it on a hostname other than `127.0.0.1`; browser mutations are origin-checked |
| `docker compose config` errors on the secret | the file does not exist yet; §2 creates it |

Last updated: 2026-09-07
