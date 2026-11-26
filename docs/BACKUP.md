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
| `tables.txt` | row count and md5 of the rows of every table, taken in the same pause as the dump |
| `references.sha256` | a sha256 checklist of every file the database names: each upsert blob of every admitted snapshot manifest, and every uploaded file |
| `archive-index.txt` | `pg_restore --list` of the dump, which proves the archive reads |
| `compose.rendered.yaml` | `docker compose config` of the stack. Not secret: the database password is only a file reference |
| `BACKUP-INFO` | format, capture time (UTC and epoch), Compose project, the database cluster's system identifier, the running pilot's image id, schema version |
| `SHA256SUMS` | sha256 of each file above |
| `SHA256SUMS.hmac` | HMAC-SHA256 of `SHA256SUMS` under the backup key, which authenticates the whole set |

**The two halves are one unit.** `session_snapshots.blobs_dir` stores absolute paths, and a manifest
is useless without the bytes it names ([DATA-INVENTORY.md](DATA-INVENTORY.md) §7). The pilot is
the only writer of both stores, so `backup` stops it, dumps, copies the volume, re-hashes every
referenced file in the stopped volume and starts the pilot again. Staging is unavailable for that
pause (7-8 s on the rehearsal data). A run that fails at any step leaves `<set>.partial`, which is
never a recovery point, and still restarts the pilot.

Deliberately outside the set: the database password and Caddy's certificates and ACME account
(secrets, held in the private vault; Caddy re-issues on restore), the backup key, the runner's
private area (there is no runner yet, D07), and anything on participants' machines.

## The backup key

Every command needs `COCURRENT_BACKUP_KEY_FILE`, the path of one file holding 64 hex digits
(`openssl rand -hex 32`), readable by its owner only. `backup.sh` refuses to run without it, and
refuses a key that sits inside the backup directory, the set, the records file's directory or the
repository. The key authenticates (HMAC-SHA256) every backup set and every records file; `restore`
accepts nothing it did not authenticate. The script reads it with the shell's own `read` and hands
it only to shell builtins, so it never appears in process arguments, the environment, output or a
log. The same file is the passphrase file of the off-host copy below.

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

Losing every copy of the key makes every backup unverifiable and every off-host copy
undecryptable.

## Take a backup

On the staging host, from the directory holding `compose.staging.yaml`, `staging.Caddyfile` and a
copy of `infra/backup.sh`, with the staging inputs from [STAGING.md](STAGING.md) exported:

```sh
export COMPOSE_PROJECT_NAME=cocurrent-staging COMPOSE_FILE=compose.staging.yaml
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
install -d -m 700 /srv/cocurrent-backups
./backup.sh backup /srv/cocurrent-backups
```

It prints the set's path, table and reference counts, sizes, the duration and the pause. Take one
before every release migration ([RELEASE.md](RELEASE.md)) and once a day.

## The copy that leaves the host

The runbook requires off-host storage that is encrypted and has restricted restore access; a copy
on the same disk as the volumes is not disaster recovery. Until the backup system is chosen, the
provider-neutral form is the set encrypted with the key file as its passphrase file:

```sh
tar -C /srv/cocurrent-backups -cf - "$set" |
  openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$COCURRENT_BACKUP_KEY_FILE" -out "$set.tar.enc"
# and back:
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$COCURRENT_BACKUP_KEY_FILE" -in "$set.tar.enc" | tar -x
```

CBC itself is not authenticated; after decryption the set's `SHA256SUMS.hmac` is what proves it
came from this key.

## Restore

Always into a **new** Compose project with its own fresh database password, never over the
database it replaces.

```sh
export COCURRENT_BACKUP_KEY_FILE=/etc/cocurrent/backup.key
# 1. From the stack the backup was taken from, now: what has been revoked or removed since.
install -d -m 700 /srv/cocurrent-records
COMPOSE_PROJECT_NAME=cocurrent-staging ./backup.sh revocations /srv/cocurrent-records
#    -> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv (+ .hmac)
# 2. The new target, within 15 minutes of that export.
install -d -m 700 /srv/cocurrent-restore-secrets
(umask 077 && openssl rand -hex 24 >/srv/cocurrent-restore-secrets/postgres_password)
export COMPOSE_PROJECT_NAME=cocurrent-staging-restore COCURRENT_STAGING_SECRETS_DIR=/srv/cocurrent-restore-secrets
./backup.sh restore /srv/cocurrent-backups/<set> /srv/cocurrent-records/cocurrent-staging-<sequence>.tsv
```

Before it creates anything, `restore` prints the export's sequence, age and record counts per kind
and asks the operator to type `OPEN`; scripted runs pass `--confirm` instead. It first copies the
set and the records into a private directory from `mktemp -d` and checks and reads only that copy,
so TMPDIR needs free space for **one more copy of the set** (point TMPDIR at a private directory
on a large enough disk).

What `restore` does, in order, and where it stops:

| Step | Stops with |
|---|---|
| The key file is present, private and outside the set, the backup directory and the records directory; every set file is a regular file, copied to the private directory; `SHA256SUMS.hmac` authenticates `SHA256SUMS`, which lists exactly the set's files, each matching; the archive holds only files and directories inside the volume; the records file parses, is authenticated by its `.hmac`, names the stack and database cluster in `BACKUP-INFO`, was exported after the capture, is the newest authentic export of that stack in its directory, and is at most 15 minutes old (or `--accept-stale-records=<reason>`, logged); the target project has no container or volume; the operator confirmed | `REFUSED`, exit 4. Nothing was created |
| `pg_restore --single-transaction --exit-on-error` into the new project's empty PostgreSQL, then every table's count and digest compared with `tables.txt` | exit 1 |
| The image's migration files must be exactly the restored ledger, so starting it neither upgrades nor refuses the copy. Otherwise use the image recorded in `BACKUP-INFO` | exit 1 |
| `uploads.tar` listed again by the tar inside the pilot image that extracts it (links, devices, absolute or `..` paths refused), extracted into the new, empty volume, then every entry of `references.sha256` re-hashed there | exit 1 |
| No records file: the pilot is not started | `HOLD_CLOSED`, exit 3 |
| Records re-applied (next section), then the whole stack started | exit 0, serving |

After exit 1 or 3 the target keeps whatever was restored, and its pilot never started; inspect
it, then remove it with `docker compose down -v`. After exit 0 run the staging smoke in RELEASE.md.

A restore **on the host where `cocurrent-staging` is running** fails with "Pool overlaps": the
staging file pins the edge subnet, and the restore's one-off pilot containers create the target's
edge network. Restore on another host, or give the target an override with another edge subnet,
Caddy address, trusted proxy and publish ports, as `infra/backup-rehearsal.sh` does.

## Reconciliation (CC-RETENTION-001)

A backup predates every decision taken after it. Restoring it alone would bring back a revoked
device or a removed person. `revocations <file>` exports ids and timestamps from the current
database, and `restore` applies them before the pilot starts. It only ever takes access away.

The records file is data and is never executed. Its header names the stack, the database cluster,
its sequence, the previous export's HMAC and the export time,
`# cocurrent revocation records v1 from <project> cluster <system id> seq <n> prev <hmac|none> epoch <s> at <UTC>`;
then one record per line, `<kind> TAB <uuid> TAB <value>`, where the value is a UTC timestamp with
microseconds for `device`, `session`, `user` and `membership`, and a uuid for `company_member`,
`team_member`, `team_manager` and `project_lead`. `<file>.hmac` authenticates it under the backup
key. Each export takes the next sequence after the newest authentic export of the same stack in the
directory, so the exports kept together are the durable sequence; keep the directory, and copy
each export off the host as it is made. `restore` refuses the whole file if any line has another
shape (a SQL statement, a psql meta-command, an empty line), if the HMAC does not match, if it
names another stack or cluster, if it is not newer than the backup's capture, if a newer authentic
export of the stack lies beside it, or if it is more than 15 minutes old. Fifteen minutes is the
restore procedure itself (export, then restore at once), far inside the RPO; anything older may
miss decisions taken since, so export again. When the source is gone and only an older export
survives, `--accept-stale-records=<reason>` accepts it: the line goes to stderr and to
`restore-overrides.log` beside the records, with the time, the export, its age, `$USER` and the
reason. `COCURRENT_RECORDS_MAX_AGE` may only lower the limit. A file with no records is valid and
still authenticated; a missing file is never read as "nothing to reconcile", it holds the restore
closed.
The records reach PostgreSQL only as `COPY` data into a temporary table, and the fixed statements
in `backup.sh` apply them inside one transaction under a role that exists only in that transaction
and may update only the four mark columns and delete only from the four access tables.

| Decision after the backup | Re-applied as |
|---|---|
| Device revoked | `pilot_devices.revoked_at` |
| Browser session revoked (sign-out, operator sign-out, password reset) | `pilot_sessions.revoked_at` |
| Account disabled | `pilot_users.disabled_at` |
| Project membership removed | `removed_at`, and a generation bump as `removeMembership` does |
| Removed from a company, a team, or as a team manager (these rows are hard-deleted) | restored rows absent from the current set are deleted |
| Approver changed or cleared | the restored appointment is deleted when the current one differs: no approver until re-appointed |

Not re-applied, because nothing records them in a form a restore can use:

- **A password reset after the backup.** Its session revocation is re-applied, but the old password
  hash comes back, so the old password signs in again.
- **Reductions that are not removals**: PM to engineer, company admin to member, the operator flag,
  a task role change, a setting tightened (for example `sharing.deliverToSessions`). The restored
  copy has the backup's values.
- **Deleted content.** The product has no deletion workflow (DATA-INVENTORY G8), so there are no
  tombstones to carry. A deletion workflow must write a record this export can include.
- **Total loss.** `revocations` reads the current database; when that is what was lost there is no
  independent current record, the restore holds closed, and opening it is an owner decision. Closing
  this needs revocation and deletion records written outside the database when they happen (an
  append-only ledger kept off the host): decision D7 in DATA-INVENTORY.md.

**Residual risk.** A restore re-applies exactly the export it is given. Every device revoked, person
removed, session ended or account disabled after the newest export that survived the disaster is
**not** re-applied, and the sequence check only knows the exports it can see: someone able to
delete the newer ones and present an older one within 15 minutes of its export is not detected.
So after any restore that used an older export, an override, or no export at all, treat every
credential as suspect before people work again: in the dashboard's operator console (or
`POST /pilot/v1/operator/users/<id>/revoke-devices` and `.../sign-out`, operator only, password
re-confirmed), revoke every user's devices and sign everyone out, so that every connector pairs
again and every person signs in again. Those routes exist today per user; there is no single
"revoke everything" action.

## Local rehearsal

```sh
infra/backup-rehearsal.sh     # from a checkout; about 65 s with a warm build cache
```

It builds the image from `git archive HEAD` (extracted, as `staging-rehearsal.sh` does) and runs the
staging file under its own projects (`cocurrent-backup-rehearsal`, `cocurrent-restore-rehearsal`,
`cocurrent-restore-held`, `cocurrent-restore-refused`) with Caddy on `127.0.0.1:18543`/`18580` and
an override that moves only the edge subnet to `10.250.244.0/28`, so it can run beside
`staging-rehearsal.sh`. Its key is a fresh one in its own temporary directory. The client half,
`infra/backup-rehearsal-client.mjs`, runs in a one-off pilot container and calls `/pilot/v1` on the
stack's own network. It prints one PASS/FAIL line per check, exits with the number of failures,
and removes every container, network, volume, image and temporary file it made.

The seed goes through the API: three users, a company, a project, members, an approver, knowledge
imported into a draft and approved in the browser with a password, a note, an uploaded file, a room,
three paired devices, two joined participants, an admitted intent and two snapshots with their
blobs. One step is a labelled fixture, as in the server's tests: no production path pins a room to
an epoch, baseline and approved check profile (HD-B), so that is done in SQL.

| Rehearsed | Prepared, not exercised |
|---|---|
| Backup of database and uploads in one pause; every referenced file re-hashed; no password in the set | Off-host transfer and the provider's storage and access control |
| Set encrypted with the key file, the stack and both volumes destroyed, the decrypted set restored into a fresh project with a new database password | A schedule. Nothing runs the backup daily, so today's RPO is "time since the last manual backup". A host timer, for example `15 3 * * * cd /srv/cocurrent && ./backup.sh backup /srv/cocurrent-backups` with the inputs and key path in its environment, plus the 26 h stale-backup alert (CC-016) is what meets 24 h |
| Restored row counts and digests, migration ledger, every referenced blob and file | Selection and expiry: 7 daily and 4 weekly points, 30-day eligibility, verified cleanup within 5 days. Set names and `BACKUP-INFO` carry the capture time this needs |
| `/healthz` and `/readyz` (schema 0017) over TLS; a pre-backup browser session and a pre-backup device authenticate; a password set before the backup signs in | Restore at production size and the operator's own time: fetching and decrypting the copy, exporting records, the smoke |
| The device revoked and the person removed after the backup stay revoked and removed | The two-client core journey and a new verification result (no runner, D07) |
| The note written after the backup is absent: data written after the last backup is lost | Restore of the product stack (`compose.product.yaml`); same services and layout, not run |
| A new snapshot with new blobs is admitted on the restored room | A restore on the host of a running staging stack (see Restore) |
| The set's files are overwritten in place as soon as the target exists; the restore still restores its authenticated private copy | Key escrow, the two operators' access and a rotation (owner inputs above) |
| Two exports in sequence, the second carrying the first's HMAC | Revoking every user's devices after a disaster restore (residual risk above) |
| Refused with no container or volume created, each for its own stated reason: a truncated dump; a truncated dump with `SHA256SUMS` recomputed; records with an injected SQL statement; records with a psql meta-command; records with a revocation dropped and a plain sha256 as their digest; authentic records of another stack; authentic records older than the backup; export 1 while export 2 lies beside it; no key file; no confirmation; an export over the age limit | |
| An over-age export passes only with `--accept-stale-records=<reason>`, which is logged | |
| Without records the restore holds closed, and the held copy still has the revoked device unrevoked | |

Also checked by hand on 2026-11-26 and not repeated by the script: before the fixes, a records file
holding a SQL statement and a `\!` line ran both (the statement changed a row; the meta-command
created a file as root in the PostgreSQL container); a well-formed forged records file with a
recomputed checksum reopened a revoked device; a set overwritten with another backup's files after
authentication was restored with the other backup's content; and an older authentic export was
accepted while a newer one existed; the HMAC matches `openssl dgst -mac HMAC` for text,
binary and keys whose pads contain NUL bytes, under both `sha256sum` and `shasum`; a blob deleted
from the volume fails the backup and leaves only `.partial` with the pilot running again; a missing
blob in a re-checksummed `uploads.tar` and an altered `tables.txt` each stop the restore before the
pilot starts; and each of these makes the rehearsal fail when removed: the reconciliation step, the
records parser, the set and records HMAC checks, the stack and capture-time binding, reading the
private copy, the export sequence check. The
transaction-scoped `cocurrent_reconcile` role was refused an update of `pilot_users.is_product_admin`,
and no such role is left after a restore.

Measured 2026-11-26 on Docker Desktop (linux/arm64), rehearsal data (59 tables, 5 referenced files,
`database.dump` about 200 KB): backup 7-8 s with the pilot stopped 7-8 s; restore 14-16 s from
the command to the stack serving; the whole rehearsal about 65 s. Against the proposed targets that is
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
