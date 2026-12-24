# Backup and restore

Adopted 2026-11-26 (CC-015). Backs up and restores one pilot stack: staging
([STAGING.md](STAGING.md)), or the product stack, which has the same services and layout. Nothing
here creates a cloud resource. Where backups are stored off the host, how often they run and which
copies are kept are prepared below but not exercised: the provider, destination and payer are open
owner decisions ([ENVIRONMENTS.md](ENVIRONMENTS.md)). The targets are the operations runbook's
proposed RPO 24 h and RTO 4 h and the proposed recovery-backup retention policy CC-RETENTION-001
(engineering library), which also says how a restore must treat deletions and revocations.

## What one backup holds

`infra/backup.sh backup` writes one directory, `<project>-<UTC stamp>/`, mode 0700, every file 0600:

| File | Content |
|---|---|
| `database.dump` | `pg_dump -Fc` of the `cocurrent` database |
| `uploads.tar` | the whole upload volume, `/var/lib/cocurrent/pilot`: uploaded files and every room's blob store |
| `tables.txt` | row count and md5 of the rows of every table, taken before the dump in the same pause, and compared again after the volume copy |
| `references.sha256` | a sha256 checklist of every file the database names: each upsert blob of every admitted snapshot manifest, and every uploaded file |
| `archive-index.txt` | `pg_restore --list` of the dump, which proves the archive reads |
| `compose.rendered.yaml` | `docker compose config` of the stack. Not secret: the database password is only a file reference |
| `BACKUP-INFO` | format, capture time (UTC and epoch), Compose project, the database cluster's system identifier, the running pilot's image id, schema version |
| `SHA256SUMS` | sha256 of each file above |
| `SHA256SUMS.hmac` | HMAC-SHA256 under the backup key of the line `cocurrent-set-v1` followed by `SHA256SUMS`, which authenticates the whole set |

**The two halves are one unit.** `session_snapshots.blobs_dir` stores absolute paths, and a manifest
is useless without the bytes it names ([DATA-INVENTORY.md](DATA-INVENTORY.md) §7). The pilot is
the only writer of both stores but one, so `backup` stops it, dumps, copies the volume, re-hashes every
referenced file in the stopped volume and starts the pilot again. The other writer is the operator
expiry ([OPERATIONS.md](OPERATIONS.md)), which only deletes: the tables are fingerprinted and the
referenced files listed before the dump and checked after the copy, so a backup taken while it
deletes fails and is taken again. Staging is unavailable for that
pause (7-8 s on the rehearsal data). A run that fails at any step leaves `<set>.partial`, which is
never a recovery point, and still restarts the pilot.

Deliberately outside the set: the database password and Caddy's certificates and ACME account
(secrets, held in the private vault; Caddy re-issues on restore), the backup key, the runner's
private area (each run removes its own; the packaged stacks run no runner), and anything on participants' machines.

## The backup key

Every command needs `COCURRENT_BACKUP_KEY_FILE`, the path of one file holding 64 hex digits
(`openssl rand -hex 32`), readable by its owner only. `backup.sh` refuses to run without it, and
refuses a key that is a symbolic link, that is not owned by the caller or root, that sits in a
group- or world-writable directory, or that sits inside the backup directory, the set, the records file's directory or the
repository. The key authenticates (HMAC-SHA256) every backup set and every records file; `restore`
accepts nothing it did not authenticate. Every tag covers a purpose line first,
`cocurrent-set-v1`, `cocurrent-records-v1` or `cocurrent-offhost-v1` (then a newline and the bytes),
so a tag made for one purpose never verifies as another: `backup.sh mac` cannot be used to sign a
set or a records file. The script reads it once per run with the shell's own
`read` and hands it only to shell builtins, so it never appears in process arguments, the
environment, output or a log. It is not the encryption key of the off-host copy below, which has
its own. Known limit: the checks read the mode bits only; an ACL (on macOS, a `+` after the mode
in `ls -le`) that grants someone else access is not detected, so keep ACLs off the key and its
directory.

Owner inputs, before staging holds anything worth restoring:

- **Who holds it:** the two named staging operators (runbook), each able to restore alone.
- **Where it lives:** on the staging host at a path such as `/etc/cocurrent/backup.key`, root or the
  operator account, mode 0600, outside every backup and records location; and escrowed in the
  private vault under separate access. A copy kept next to the backups defeats it.
- **Rotation:** generate a new key, keep using `backup` with it, and keep the old key in the vault
  until every set it authenticated has expired (30 + 5 days under CC-RETENTION-001). A set can be
  verified and restored only with the key that made it. A records export is usable for 15 minutes
  (below), but the export sequence is read from earlier exports, so start a new records directory
  when the key changes. Rotate at once if the key may have leaked: an attacker with it can forge
  sets and records.

Losing every copy of the key makes every backup and every off-host copy unverifiable; losing the
encryption key makes every off-host copy undecryptable.

## Take a backup

On the staging host, from the directory holding `compose.staging.yaml`, `staging.Caddyfile` and a
copy of `infra/backup.sh`, with the staging inputs from [STAGING.md](STAGING.md) exported:

```sh
export COMPOSE_PROJECT_NAME=cocurrent-staging COMPOSE_FILE=compose.staging.yaml
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
install -d -m 700 /srv/cocurrent-backups
./backup.sh backup /srv/cocurrent-backups
```

It prints the set's path, table and reference counts, sizes, the duration and the pause. It refuses
(exit 4) a stack whose database still carries a restore's UNRECONCILED mark (see Restore). Take one
before every release migration ([RELEASE.md](RELEASE.md)) and once a day.

An export that finishes while a backup runs writes its record (an activity row, or an operator action) and so makes
that backup fail ("the database changed during the backup"): run the backup again.

## The copy that leaves the host

The runbook requires off-host storage that is encrypted and has restricted restore access; a copy
on the same disk as the volumes is not disaster recovery. Until the backup system is chosen, the
provider-neutral form is the set encrypted under its **own** key file (`openssl rand -hex 32`,
mode 0600, held and escrowed like the backup key but separately), then authenticated: AES-CBC
is not authenticated, and an altered ciphertext decrypts to altered plaintext, so nothing may
decrypt or unpack a copy whose HMAC (over the ciphertext, under the backup key) does not match.

```sh
export COMPOSE_PROJECT_NAME=cocurrent-staging COMPOSE_FILE=compose.staging.yaml
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
tar -C /srv/cocurrent-backups -cf - "$set" |
  openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:/etc/cocurrent/offhost.key -out "$set.tar.enc"
./backup.sh mac "$set.tar.enc" >"$set.tar.enc.hmac"   # ship both files
# and back, as the operator account (never root), in a private directory; mkdir fails if the
# target exists, so it is new and empty:
./backup.sh mac --verify "$set.tar.enc" "$set.tar.enc.hmac" &&
  mkdir -m 700 /srv/cocurrent-recovered &&
  openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/etc/cocurrent/offhost.key -in "$set.tar.enc" |
    tar -x -C /srv/cocurrent-recovered
```

`mac --verify` exits 0 only when the tag file holds exactly 64 hex digits (with or without one
trailing newline) and matches; a refused key, a missing, empty or directory tag, a tag followed by
anything else, or any other mismatch is exit 4 with `REFUSED`.

Unpack only after the HMAC matched, and never as root: a non-root `tar` cannot create device
files or set other owners. `backup.sh mac` reads the key the same way as every other command, and
its tags (purpose `offhost`) are never valid for a set or records.
After unpacking, `restore` still authenticates the set itself (`SHA256SUMS.hmac`).

## Restore

**Deleted things stay deleted** ([OPERATIONS.md](OPERATIONS.md) "Operator deletion"). The revocation
records also carry each mark, undo and purge (ids and times). A restore applies them before opening:
a mark hides again at once, and what was purged since the backup is purged again (`delete-cli.js
replay`, run by `restore`); the pilot refuses to start while such a purge is still due. A backup taken
before migration 0022 cannot record deletions: if any were made since, its restore stays closed.
**Take a new backup right after upgrading to 0022.** Without current records a restore brings back
everything deleted since the export it is given.

Always into a **new** Compose project with its own fresh database password, never over the
database it replaces.

A backup older than an expiry brings the expired snapshots, blobs, runner output and rows back:
**run the operator expiry again after the restore** ([OPERATIONS.md](OPERATIONS.md) "Operator
expiry").

```sh
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
# 1. From the stack the backup was taken from, now: what has been revoked or removed since.
install -d -m 700 /srv/cocurrent-records
COMPOSE_PROJECT_NAME=cocurrent-staging ./backup.sh revocations /srv/cocurrent-records
#    -> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv (+ .hmac)
# 2. The new target, within 15 minutes of that export. Its password file is 0644 in a 0700
#    directory, exactly as in STAGING.md (the pilot, uid 1000, reads the bind-mounted file).
export COMPOSE_PROJECT_NAME=cocurrent-staging-restore COCURRENT_STAGING_SECRETS_DIR=/srv/cocurrent-restore-secrets
(
  set -eu
  dir="${COCURRENT_STAGING_SECRETS_DIR:?export the inputs first}"
  install -d -m 700 "$dir"
  openssl rand -hex 24 > "$dir/postgres_password"
  chmod 644 "$dir/postgres_password"
)
./backup.sh restore /srv/cocurrent-backups/<set> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv
```

Before it creates anything, `restore` prints the export's sequence, age and record counts per kind
and asks the operator to type `OPEN`; scripted runs pass `--confirm` instead. `COMPOSE_PROJECT_NAME`
must be lowercase letters, digits, `-` and `_`. It first copies the
set and the records into a private 0700 directory, `${TMPDIR:-/tmp}/cocurrent-restore.XXXXXX`
(a template, because macOS `mktemp -d` ignores TMPDIR otherwise), and checks and reads only that
copy, so TMPDIR needs free space for **one more copy of the set** (point TMPDIR at a private
directory on a large enough disk). Every exit, Ctrl-C and SIGTERM removes it; only SIGKILL (or a
power cut) leaves that plaintext copy behind: find it with `ls -d "${TMPDIR:-/tmp}"/cocurrent-restore.*`
and remove it with `rm -rf`. Two restores into one project cannot overlap: the first holds
`/tmp/cocurrent-restore-<project>.lock` until it exits, and a killed restore leaves it, to be
removed by hand once no restore runs (the refusal names the uid that owns it). If `docker` cannot
list the target's containers and volumes, the restore refuses rather than assume it is empty.

What `restore` does, in order, and where it stops:

| Step | Stops with |
|---|---|
| The key file is present, yours or root's, private, in a directory only its owner writes, and outside the set, the backup directory and the records directory; every set file is a regular file, copied to the private directory; `SHA256SUMS.hmac` authenticates `SHA256SUMS`, which lists exactly the set's files, each matching; the archive holds only files and directories inside the volume; the records file parses, is authenticated by its `.hmac`, names the stack and database cluster in `BACKUP-INFO`, was exported after the capture, is the newest export of that stack in its directory, where every export authenticates and they form one chain, and is at most 15 minutes old (or `--accept-stale-records=<reason>`); the records directory is writable (`restore.log`); no other restore holds the target's lock; the target project has no container or volume; the operator confirmed | `REFUSED`, exit 4 (2 for a bad option). Nothing was created |
| The UNRECONCILED mark is made in the new project's empty PostgreSQL, then `pg_restore --single-transaction --exit-on-error` of the set's own archive index without any mark the set carries, then every table's count and digest compared with `tables.txt`, and every other object of the load list (index, constraint, trigger, function, sequence, view) checked present | exit 1 |
| The image's migration files must be exactly the restored ledger, so starting it neither upgrades nor refuses the copy. Otherwise use the image recorded in `BACKUP-INFO` | exit 1 |
| `uploads.tar` listed again by the tar inside the pilot image that extracts it (links, devices, absolute or `..` paths refused), extracted into the new, empty volume, then every entry of `references.sha256` re-hashed there | exit 1 |
| No records file: the pilot is not started | `HOLD_CLOSED`, exit 3 |
| Password resets this restore would undo are listed; unless `--accept-undone-resets` was given, nothing is re-applied and the pilot is not started | `HOLD_CLOSED`, exit 3 |
| Records without role lines (an older `backup.sh` made them): roles cannot be checked; unless `--accept-unchecked-roles` was given, nothing is re-applied and the pilot is not started | `HOLD_CLOSED`, exit 3 |
| Records re-applied and the mark dropped in one transaction (next section), then the whole stack started | exit 0, serving |

**The UNRECONCILED mark.** Before it loads the dump, `restore` creates a login event trigger
(`cocurrent_unreconciled_restore`, PostgreSQL 17, calling `cocurrent_restore.unreconciled()` in
its own schema) in the target's empty database. Until the reconciliation drops both, in the same
transaction that re-applies the records, the database refuses every login with
`UNRECONCILED RESTORE: ...`, except `backup.sh`'s own (which connects with `event_triggers=off`).
So an ordinary start of a target left by exit 1, exit 3, Ctrl-C or SIGTERM cannot serve the
unreconciled copy: `docker compose up` fails, and the pilot's log shows the message as it exits.
It lives in the database rather than in the server because every start path, any compose file or
a direct `node`, has to log in, and it needs no server change or migration. It stops accidental
and ordinary starts, **not a deliberate bypass**: the pilot's database role is the bootstrap
superuser, so anyone who sets `event_triggers=off` on purpose (`PGOPTIONS`, `ALTER ROLE`,
`ALTER DATABASE`, `ALTER SYSTEM`, connection options) gets past it. A non-superuser application
role for the pilot is an open item. `backup` refuses a database that still carries any part of the
mark (the trigger, even disabled, or the `cocurrent_restore` schema): a copy that was opened by
hand must be reconciled, or have both dropped, before it can be backed up. A set that carries the
mark anyway (an older set, or that refusal bypassed) still restores: `restore` loads the set's own
`archive-index.txt` without the event trigger and anything in `cocurrent_restore`, under its own
new mark. The filter reads the index's type and schema columns, so a `public` object that happens
to be named `cocurrent_restore` is kept, and every object of the load list is checked present
after the load.

From a held or failed target there is one way forward: export current records, remove the target
and restore again, within 15 minutes of the export.

```sh
COMPOSE_PROJECT_NAME=cocurrent-staging ./backup.sh revocations /srv/cocurrent-records
docker compose -p cocurrent-staging-restore -f compose.staging.yaml down -v
./backup.sh restore /srv/cocurrent-backups/<set> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv
```

To inspect a held copy, pass the mark the way the script does:
`docker compose exec -T -e PGOPTIONS=-cevent_triggers=off postgres psql -U cocurrent -d cocurrent`.
With no current system to export from, opening without records is an owner decision; it means
dropping the mark by hand in that session (`DROP EVENT TRIGGER cocurrent_unreconciled_restore;
DROP SCHEMA cocurrent_restore CASCADE;`) and then the residual-risk steps below. After exit 0 run the staging smoke in RELEASE.md. If the
last step fails, the restore is complete and reconciled but the stack did not come up healthy and
may be partly running: `docker compose ps` and `logs` say why.

A restore **on the host where `cocurrent-staging` is running** fails with "Pool overlaps": the
staging file pins the edge subnet, and the restore's one-off pilot containers create the target's
edge network. Restore on another host, or give the target an override with another edge subnet,
Caddy address, trusted proxy and publish ports, as `infra/backup-rehearsal.sh` does.

**Rollback on the same staging host.** The live stack holds the pinned subnet and ports 80/443, so
it must be down (its volumes kept) between the export and the restore, and all of it must fit in
15 minutes from the export:

```sh
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
COMPOSE_PROJECT_NAME=cocurrent-staging ./backup.sh revocations /srv/cocurrent-records   # 1. export
docker compose -p cocurrent-staging -f compose.staging.yaml down    # 2. no -v: volumes kept
export COMPOSE_PROJECT_NAME=cocurrent-staging-restore COCURRENT_STAGING_SECRETS_DIR=/srv/cocurrent-restore-secrets
./backup.sh restore /srv/cocurrent-backups/<set> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv
# 3. if it fails: docker compose -p cocurrent-staging-restore -f compose.staging.yaml down -v,
#    then bring the old stack back: docker compose -p cocurrent-staging -f compose.staging.yaml up -d --wait
```

The old project's volumes stay until the owner decides to remove them (`down -v` on it).

## Reconciliation (CC-RETENTION-001)

A backup predates every decision taken after it. Restoring it alone would bring back a revoked
device or a removed person. `revocations <directory>` exports ids and timestamps from the current
database, and `restore` applies them before the pilot starts. It only ever takes access away.

The records file is data and is never executed. Its header names the stack, the database cluster,
its sequence, the previous export's HMAC and the export time,
`# cocurrent revocation records v1 from <project> cluster <system id> seq <n> prev <hmac|none> epoch <s> at <UTC>`;
then one record per line, `<kind> TAB <uuid> TAB <value>`, where the value is a UTC timestamp with
microseconds for `device`, `session`, `user`, `membership` and `password` (a user's id and the time
of an operator password reset; never a hash), and a uuid for `company_member`, `team_member`,
`team_manager` and `project_lead`, and for the roles held now: `company_admin` (company, user),
`project_pm`, `project_member`, `project_viewer` (membership, user), `operator` (user, user) and one
`roles_recorded` line of zero ids, which says the export holds roles. `<file>.hmac` authenticates it under the backup key (purpose
`records`). Each
export takes the next sequence after the newest export of the same stack in the directory and
names its HMAC, so the exports kept together are the durable sequence; keep the directory, and
copy each export off the host as it is made. A failed export leaves only `<n>.tsv.partial` (and
perhaps `<n>.tsv.hmac`), which the next run overwrites. `restore` refuses the whole file if any
line has another shape (a SQL statement, a psql meta-command, an empty line), if the HMAC does not
match, if it names another stack or cluster, if it is not newer than the backup's capture, if any
`*.tsv` beside it does not authenticate, if that stack's exports there do not form one chain (each
carrying its predecessor's HMAC; a pruned beginning is allowed, a gap or a duplicate is not), if a
newer export lies beside it, or if it is more than 15 minutes old. Fifteen minutes is the restore
procedure itself (export, then restore at once), far inside the RPO; anything older may miss
decisions taken since, so export again. When the source is gone and only an older export survives,
`--accept-stale-records=<reason>` accepts it. The override goes to stderr before the
confirmation; it is recorded in the restored database's `cocurrent_restore_overrides` table inside
the reconciliation's transaction (so a failed reconciliation records nothing), and written to
`restore.log` beside the records only after that transaction committed (mode 0600: the time, the
export, its age, `$USER`, the real uid and account name, `SUDO_USER` when set, the target, the
reason). A restore refused at the target check or the confirmation writes nothing.
`restore` refuses to start when that directory cannot be written. `COCURRENT_RECORDS_MAX_AGE` may
only lower the limit. A file with no records is valid and still authenticated; a missing file is
never read as "nothing to reconcile", it holds the restore closed.
The records reach PostgreSQL only as `COPY` data into a temporary table, and the fixed statements
in `backup.sh` apply them inside one transaction under a role that exists only in that transaction
and may update only the mark columns (`revoked_at`, `disabled_at`, `removed_at` with the membership
`generation`, and a pairing's `expires_at`) and the three role columns (company `role`, membership
`authority`, `is_product_admin`), and delete only from the four access tables.

| Decision after the backup | Re-applied as |
|---|---|
| Device revoked | `pilot_devices.revoked_at` |
| Browser session revoked (sign-out, operator sign-out, password reset) | `pilot_sessions.revoked_at` |
| Account disabled | `pilot_users.disabled_at` |
| Project membership removed | `removed_at`, and a generation bump as `removeMembership` does |
| Removed from a company, a team, or as a team manager (these rows are hard-deleted) | restored rows absent from the current set are deleted |
| Approver changed or cleared | the restored appointment is deleted when the current one differs: no approver until re-appointed |
| Device pairing approved and not yet claimed (any, at restore time) | expired, as revoking devices or removing a member does: it could mint a credential |
| Company admin made a member | `role` lowered to `member` |
| Project PM made an engineer or viewer, engineer made a viewer | `authority` lowered, with a generation bump |
| Operator flag removed | `is_product_admin` cleared |

**Roles are only ever lowered.** Where the backup gives more than the records, it is lowered to
the record; where it gives less (a promotion since the backup) it is left as the backup has it and
listed (`promoted since the backup, NOT raised: ...`, ids only), for an operator to raise on
purpose. If that leaves a company with no admin, or a project with members and no PM, who can sign
in, nobody is raised: the restore names it (`company with NO usable admin`, `project with NO usable
PM`). Restore an admin in the operator console (or
`POST /pilot/v1/operator/companies/<id>/admins`); a company admin then appoints the PM. If the
operator flag itself was moved to another account, nobody may be left with it: raise it in the
database by the listed user id.

Records made before roles were recorded have no role lines. The restore then says `ROLES COULD NOT
BE CHECKED` and stays closed (`HOLD_CLOSED`, exit 3): export again with the current `backup.sh`
(the script reads either stack). Only if that is impossible, `--accept-unchecked-roles` opens it
with every role as the backup has it, logged like the other acceptances; then check every company
admin, project role and operator flag by hand before people work.

**Password resets are listed, not re-applied.** The session revocation of a reset is re-applied,
but the restored copy holds the old password hash, so the pre-backup password signs in again and
the new one does not. The export carries every operator password reset (user id and time); a
reset the restored copy does not hold happened after the backup (the match is on the user and the
exact time). Before it re-applies anything, `restore` prints `WARNING: <n> PASSWORD RESETS UNDONE`
with each such username and id. Without `--accept-undone-resets` it then stops with `HOLD_CLOSED`
(exit 3), the target still marked and nothing re-applied; the way forward is the one above (remove
the target, restore again with the flag, within 15 minutes of a fresh export), and writes nothing to
`restore.log`. With the flag, the acceptance goes to `cocurrent_restore_overrides` inside the
reconciliation's transaction, and the list and an `ACCEPTED <n> undone password reset(s)` line
(user, uid, sudo user) to `restore.log` once it committed; then reset each listed password again
(operator console, or `POST /pilot/v1/operator/users/<id>/password`) before people work. With
`--accept-stale-records` the warning says the list may be incomplete: resets after the export are
not in it.

Not re-applied, because nothing records them in a form a restore can use:
- **A task role change.** It decides which role-addressed notes a person receives. The restored
  copy has the backup's value.
- **Settings.** The restored copy has the backup's values; check them by hand (next section).
- **Deleted content.** The product has no deletion workflow (DATA-INVENTORY G8), so there are no
  tombstones to carry. A deletion workflow must write a record this export can include.
- **Total loss.** `revocations` reads the current database; when that is what was lost there is no
  independent current record, the restore holds closed, and opening it is an owner decision. Closing
  this needs revocation and deletion records written outside the database when they happen (an
  append-only ledger kept off the host): decision D7 in DATA-INVENTORY.md.

### Settings to check after a restore

These decide who may do what, and come back as the backup has them, so one tightened since is loose
again. The restore prints this reminder (`CHECK BY HAND`).

| Setting | What it widens | Where |
|---|---|---|
| `rooms.join` | which project roles may join a room | Project settings; company defaults in Company settings |
| `rooms.create`, `rooms.sessionsMayCreate` | which roles, and whether their sessions, may create a room | same |
| `rooms.close` | which roles may close a room | same |
| `sharing.roles` | who may share a note | same |
| `sharing.deliverToSessions` | whether teammate shares reach native sessions | same |
| team `sharing.defaultAudience` | whether a share goes to the project or only the team by default | Team settings |

In the dashboard open each company's and project's settings and compare them with the source stack,
if it can still be read: its settings history (`GET /pilot/v1/settings/<scope>/<id>/history`) or
`SELECT scope, scope_id, settings, updated_at FROM pilot_settings WHERE scope <> 'user'` lists what
changed after the backup's `captured_at`. The restored copy's own history ends at the backup.

**Residual risk.** A restore re-applies exactly the export it is given. Every device revoked, person
removed, session ended, account disabled or password reset after the newest export that survived
the disaster is **not** re-applied or listed. The sequence check knows only the exports it can
see: a damaged, unauthenticated or out-of-chain export beside the given one stops the restore, but
someone able to delete every newer export (both files) or to present an old export alone in a
fresh directory is bounded only by the 15-minute age limit. So after any restore that used an
older export, an override, or no export at all, treat every credential as suspect before people
work again: in the dashboard's operator console (or
`POST /pilot/v1/operator/users/<id>/revoke-devices`, `.../sign-out` and `.../password`, operator
only, password re-confirmed), revoke every user's devices, sign everyone out **and reset every
password** (signing out alone leaves an undone reset's old password working), so that every
connector pairs again and every person signs in again with a new password. Those routes exist
today per user; there is no single "revoke everything" action.

## Local rehearsal

```sh
infra/backup-rehearsal.sh     # from a checkout; about 5 minutes with a warm build cache
```

It builds the image from `git archive HEAD` (extracted, as `staging-rehearsal.sh` does) and runs the
staging file under its own projects (`cocurrent-backup-rehearsal`, `cocurrent-restore-rehearsal`,
`cocurrent-restore-refused`) with Caddy on `127.0.0.1:18543`/`18580` and
an override that moves only the edge subnet to `10.250.244.0/28`, so it can run beside
`staging-rehearsal.sh`. Its keys are fresh ones in its own temporary directory, and it crafts
test sets and records under them with `openssl dgst -mac HMAC`, independently of `backup.sh`. The client half,
`infra/backup-rehearsal-client.mjs`, runs in a one-off pilot container and calls `/pilot/v1` on the
stack's own network. It prints one PASS/FAIL line per check, exits with the number of failures,
and removes every container, network, volume, image and temporary file it made.

The seed goes through the API: six users (one password reset by the operator), a company with a
team, a placement and a manager, a second company admin and a PM, a project, members, an approver, knowledge imported into a draft
and approved in the browser with a password, a note, an uploaded file, a room, three paired devices
and one approved but unclaimed pairing, two joined participants, an admitted intent and two
snapshots with their blobs. One step is a labelled fixture, as in the server's tests: no production path pins a room to
an epoch, baseline and approved check profile (HD-B), so that is done in SQL.

| Rehearsed | Prepared, not exercised |
|---|---|
| Backup of database and uploads in one pause; every referenced file re-hashed; no password in the set, searched in the dump's plain text (`pg_restore -f -`); `SHA256SUMS.hmac` equals `openssl dgst -mac HMAC` under the key | Off-host transfer and the provider's storage and access control |
| Set encrypted under its own key and authenticated (`backup.sh mac`; `mac --verify` refuses one added byte, an empty tag, a tag plus a junk line, a directory and a missing key, and accepts a tag without its newline), the stack and both volumes destroyed, the copy authenticated, decrypted and unpacked as a non-root user into an empty directory | A schedule. Nothing runs the backup daily, so today's RPO is "time since the last manual backup". A host timer, for example `15 3 * * * cd /srv/cocurrent && ./backup.sh backup /srv/cocurrent-backups` with the inputs and key path in its environment, plus the 26 h stale-backup alert (CC-016) is what meets 24 h |
| Without records the restore holds closed (exit 3) with the revoked device still unrevoked in it, the mark committed before the load (transaction order), and `docker compose up` on it fails on the UNRECONCILED mark with nothing serving; with records but undone resets not acknowledged it holds closed listing them, nothing re-applied or logged; `backup` refuses a copy opened by disabling the trigger; a set carrying the mark (refusal bypassed) restores cleanly under the restore's own mark; a reconciliation sabotaged at its last data statement exits 1 with FAILED and applies nothing (device still unrevoked, mark in place, no role) | Selection and expiry: 7 daily and 4 weekly points, 30-day eligibility, verified cleanup within 5 days. Set names and `BACKUP-INFO` carry the capture time this needs |
| That held target removed with `down -v` and restored again with records (stale on purpose, with `--accept-stale-records`): row counts and digests, migration ledger, every referenced blob and file | Restore at production size and the operator's own time: fetching and decrypting the copy, exporting records, the smoke |
| `/healthz` and the bare public `/readyz` (503 `{"ready":false}`: verification is off) over TLS; a pre-backup browser session and a pre-backup device authenticate; a password set before the backup signs in | The two-client core journey and a new verification result (no runner, D07) |
| A company admin and a PM demoted after the backup are refused an admin act and a PM act after the restore, and the restore counts both as lowered; records without role lines hold it closed | A promotion since, and a company or project left without an admin or PM (`deletion-restore.integration.ts`) |
| After the backup and re-applied: a device revoked, a person removed from the company, a browser session signed out, an account disabled, a team placement and a team manager removed, the approver changed; an approved unclaimed pairing expires | Restore of the product stack (`compose.product.yaml`); same services and layout, not run |
| With `--accept-undone-resets`, the resets after the backup are listed as undone (one only before it is not; one before and after is), with "may be incomplete" for the stale export, on stderr and in `restore.log`, and the acceptance and the override are in `restore.log` (0600, real uid) and in `cocurrent_restore_overrides` | A restore on the host of a running staging stack, and the same-host rollback sequence (see Restore) |
| The note written after the backup is absent: data written after the last backup is lost; a new snapshot with new blobs is admitted on the restored room | Key escrow, the two operators' access and a rotation (owner inputs above) |
| The set's files and the records file are overwritten in place as soon as the target exists; the restore still uses its authenticated private copy, which sits in TMPDIR and is gone after every restore | Revoking every device, signing everyone out and resetting every password after a disaster restore (residual risk above) |
| Two exports in sequence, the second carrying the first's HMAC; a failed export's `.partial` and lone `.hmac` do not block the next | The key owner check (needs a second account) and the final `compose up` failure message |
| Refused with no container or volume created, each for its own stated reason: a truncated dump; a truncated dump with `SHA256SUMS` recomputed; a whole set sealed under another key; a set tagged by `backup.sh mac`; a sealed set whose `uploads.tar` holds a symbolic link; records with an injected SQL statement; with a psql meta-command; with a revocation dropped and a plain sha256 as their digest; an export tagged by `backup.sh mac`; authentic records with extra text in the header; of another stack; of the same project name on another cluster; of the same cluster under another project name; older than the backup; export 1 while export 2 lies beside it; export 1 while export 2 beside it fails its HMAC; an export 2 not carrying export 1's HMAC; records dated an hour ahead; an export 1000 s old under the default 900 s limit; `COCURRENT_RECORDS_MAX_AGE` raised above it (exit 2); no key file; a key its group can read; a key in a group-writable directory; a key inside the records directory; no confirmation; a `docker` that cannot list the target; a read-only records directory; another restore holding the lock; an export over a lowered limit; a stale override for a restore refused at the confirmation, and for a target that already exists, neither of which is then logged | |

Checked by hand on 2026-11-26 before the first fixes, and not repeated by the script: a records
file holding a SQL statement and a `\!` line ran both (the statement changed a row; the
meta-command created a file as root in the PostgreSQL container); a well-formed forged records file
with a recomputed checksum reopened a revoked device; a set overwritten with another backup's files
after authentication was restored with the other backup's content; an older authentic export was
accepted while a newer one existed. Also by hand: a blob deleted from the volume fails the backup
and leaves only `.partial` with the pilot running again; a missing blob in a re-checksummed
`uploads.tar` and an altered `tables.txt` each stop the restore before the pilot starts; the
transaction-scoped `cocurrent_reconcile` role was refused an update of
`pilot_users.is_product_admin`, and no such role is left after a restore; the key owner check
refuses a key file when `id -u` reports another uid (exit 4). An earlier version of this paragraph
said that removing any of a list of protections failed the rehearsal; for several of them that was
not true, which is why the checks above were added.

Mutation run, 2026-11-26: 39 mutants of `backup.sh`, each applied alone, each run through the whole
rehearsal. 38 make it fail: a raised default age limit; no future-date check; no "may only lower"
check; no cluster binding; no project binding; no key mode check; no key location check; HMAC
under a constant zero key; broken session and user reconcile clauses (one each); no-op team
manager, team member and approver deletes (one each); reconciliation reading the original records
file; no temp-dir cleanup; both archive checks removed; no records header check; no UNRECONCILED
mark; the mark never dropped; no password records exported; every reset listed; no "may be
incomplete" note; no pairing expiry; a damaged export ignored; no chain check; a `.partial` that
blocks again; the override logged before the target check; no `umask` (log readable by others);
no real uid; no database override record; no read-only directory check; no lock; the lock never
released; no writable-directory check on the key; `mktemp -d` without the TMPDIR template; a
constant `mac`; `mac` producing records tags; no purpose line in the HMAC. Two of these first
survived and were caught only after the rehearsal itself was fixed (it ended with exit 0 when a
command stopped it early, and its own umask hid the log mode). One survives: removing the key owner
check, which needs a second account to rehearse (checked by hand, above). Not mutated: the
in-container archive check on its own (only the host-side one is reached by a crafted archive), and
the wording of the HOLD_CLOSED and FAILED messages.

Second mutation round, after the verifier's review: 9 mutants, each alone. 7 make the rehearsal
fail: the mark's schema dumped by `backup`; `mac` producing set tags; the password match without
its time; the mark made after the load; an override logged before the confirmation; no hold for
unacknowledged undone resets; the acceptance not recorded in the database. 2 survive:
reconciliation run outside one transaction (no rehearsal check makes its last statement fail yet:
open), and `mac --verify` without its tag-format check (equivalent: a refused key or an empty or
malformed tag already fails the comparison).

Third round, after the delta review, 2026-11-27: 7 mutants, each alone; all 7 make the rehearsal
fail: reconciliation without `-1`; `backup` accepting a copy that still carries the mark; `restore`
loading a mark the set carries; the audit rows written outside the reconciliation's transaction;
`mac --verify` comparing only the tag file's first line; the undone-reset list logged before the
hold decision; a failing `docker` listing read as an empty project. Both survivors of the second
round are now caught: the transaction check exists, and a tag followed by a junk line makes the
format check of `mac --verify` matter.

Measured 2026-11-27 on Docker Desktop (linux/arm64), rehearsal data (59 tables, 5 referenced files,
`database.dump` about 200 KB): backup 9 s with the pilot stopped 7-9 s; restore 21-24 s from
the command to the stack serving; the whole rehearsal, with its seven restores, about 5 minutes. Against the proposed targets that is
far inside RTO 4 h for the scripted part, and says nothing yet about size or operator time.

## Landmines

- `backup` stops the pilot for the duration of the copy. Run it in the maintenance window; the
  pause grows with the volume.
- Browser sessions last 12 hours. A restore older than that brings back expired sessions, which
  correctly fail; devices do not expire.
- The data directory `/var/lib/cocurrent/pilot` is fixed in every compose file and in the stored
  blob paths. Moving it breaks every restored snapshot.
- `tables.txt` hashes each table in memory with `string_agg`; above roughly 1 GB per table it needs
  chunked hashing.
- `pg_restore` runs the dump's SQL as the database owner. The HMAC is what stands between a forged
  set and the restore target; anyone holding the key can forge one, which is why the key lives
  apart from the backups and is rotated on any suspicion.
