# Operations and eventual publication

## Deployments in this task
None. This packet creates a local Git repository only. No GitHub remote, hosted service, scheduled run or agent dispatch has been created.

## Pilot topology
One API process, PostgreSQL, persistent project blob storage, one team-controlled runner host and local companions. API and dashboard can share an origin through a production reverse proxy. Local dev ports are specified in ENGINEERING.
Operator creates project/epoch, source policy, principals and allowed check profile. Participants enroll their selected repository after source disclosure. Runner receives a synthetic or authorized base repository at the same B.

## Readiness
API health means process responsiveness only. Readiness additionally checks DB, writable blob directory and outbox backlog. Runner readiness requires exact Git/runtime/image/profile and base availability. Adapter doctor exposes supported modes without printing provider configuration.
Do not use a provider command that prints credentials merely to check liveness.

## Metrics
Stable-save-to-server, server-to-UI, local preflight duration, queued context age, source bytes, dropped/replayed events, capture retries, epoch mismatch, outbox age, job wait, assembly/check duration, current-candidate lag, unsupported coverage, false alerts and process crashes.
Record distributions and sample counts. Fixture timings are not customer-scale SLO evidence.

## Incident handling
API down: keep local outbox, mark stale, avoid blocking ordinary coding.
Disk full: reject new acceptance, retain existing source; do not silently discard current blobs.
Bad candidate: preserve exact inputs/evidence; rerun in new attempt.
Companion corruption: preserve local DB, start new session binding after explicit recovery; never reset participant Git state.
Provider updates: disable unproven adapter modes; rerun native capability suite.
Credential exposure: revoke affected Cocurrent principal, redact future logs, preserve audit record without copying credential.
Retention/purging needs explicit operator authorization in pilot.

## Backups
Back up DB and referenced blob manifests consistently. Restore to separate environment, verify every referenced hash and event cursor, then execute one synthetic candidate. A DB-only restore can produce missing source and must not be called complete.

## Future public GitHub publication
When user explicitly says to publish:
1. Confirm repository name, destination owner and public visibility.
2. Run planning and implemented product gates; record actual status.
3. Inspect complete staged tree and history for real source data, credentials, logs, private paths and runtime files.
4. Decide license with user; public visibility alone gives no open-source license.
5. Create public repository through authorized GitHub tooling and push an exact reviewed commit.
6. Verify local and remote default-branch SHA match. Do not auto-merge implementation PRs.
7. Record URL and publication commit in coordination/STATE.json.

No step above is authorized to execute merely because it is written here.
