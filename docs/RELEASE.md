# Release checklist

Adopted 2026-10-06 (CC-014). Applies the branch flow in `docs/ENVIRONMENTS.md`:
`feature → uat → staging → production`, every step a reviewed pull request, nothing merged
automatically. No environment is provisioned yet (CC-013, CC-045), so the deploy steps below are
the procedure to follow once one exists; nothing here deploys anything by itself.

## Version

Tags are created only on `production`. Existing tags are `planning-v0.2.0` and `launch-v0.2.1`, and
`package.json` says `0.2.0`, so **the first production tag is `v0.3.0`** (the next engineering-plan
version above 0.2.x). After that, use SemVer: patch for a compatible fix, minor for a compatible
capability, major for an incompatible contract or configuration change. A published tag is never
moved or reused.

## The order

Build, manifest, rehearsal, staging, production. Each step is below; promotion is always a person
merging a reviewed pull request and deploying. Roll back by the rule in
[Rollback](#rollback-is-forward-repair).

## Not decided: there is no registry

No image registry is chosen (owner decision), so nothing pushes an image and no registry digest
exists. A "local image ID" names bytes on one Docker host only. Until a registry is chosen, staging
and production cannot be given "the same image": moving one by `docker save` / `docker load` and
comparing IDs is possible but has not been rehearsed, and `infra/compose.staging.yaml` is written
for `<repository>@sha256:…`. Choosing the registry, and then pushing by digest with SBOM and
provenance attestations (docs/SUPPLY-CHAIN.md), is the open part of this checklist.

## Tools

| what | command | needs |
|---|---|---|
| Release manifest | `node scripts/release-manifest.mjs --environment <uat\|staging\|production> --out <dir> [--version v0.3.0] [--image sha256:…]` | clean tree at the candidate SHA, `corepack pnpm build` done |
| Manifest tests | `node --test scripts/release-manifest.test.mjs` | built workspace |
| Migration checksum ledger | `corepack pnpm --filter @cocurrent/server test` (`test/migration-ledger.test.ts`), or `cd apps/server/migrations && shasum -a 256 -c ../../../docs/release/MIGRATIONS.sha256` | nothing |
| Image fallback rehearsal | `infra/release-rehearsal.sh` (previous and current images on disposable data: upgrade, journeys, refusal, restore) | Docker, expect, full Git history |
| Upgrade + fallback rehearsal | `COCURRENT_TEST_DATABASE_URL=… corepack pnpm test:integration` (`test/release-upgrade.integration.ts`) | disposable PostgreSQL, full Git history |

The manifest tool writes `release-inventory.json` (source SHA, lockfile sha256, pinned and actual
Node, pinned pnpm, every migration with its sha256, the checksum ledger's sha256, every built
`dist/` file with its sha256, the sha256 of each file that decides how it is packaged and run
(`.dockerignore`, the Dockerfile, the entrypoint, `backup.sh`, the product and staging compose
files, the Caddyfile), the base images by digest, the local image ID when given, and configuration
variable **names** — never values) and
`release-manifest.json`, the engineering-library `release-manifest` 1.0 record validated against
`docs/release/release-manifest.schema.json` (a byte copy of the library schema). The manifest's
`identities` carry the source SHA, `artifact_digest` (sha256 of the sorted `dist/` file list) and
`config_digest` (sha256 of the variable names and those deploy files); its `evidence[0]` carries
the inventory's sha256.
Hashing the manifest therefore pins source, dependencies, build and configuration surface at once.
"Dependencies" means the pnpm workspace: `website/` has its own `package-lock.json`, is not part of
the release artifact, and neither the manifest nor `scripts/sbom.mjs` covers it
(docs/SUPPLY-CHAIN.md).
Output is byte-identical for the same commit, build and toolchain, and the tool refuses a
Dockerfile or compose image that is not pinned by digest. To refresh a digest, run
`docker buildx imagetools inspect <name:tag>`, take the index `Digest:`, and change every
occurrence in `infra/` in one reviewed change.

What the manifest cannot claim yet:

- `status` is always `PLANNED`. `profile_digest` and `policy_digest` (approved check profile and
  runner policy) have no producer, and the schema refuses `CANDIDATE` without them.
- All 18 `REL-xx` gates start `NOT_RUN`. A human records results with execution evidence; the tool
  never marks a gate.
- `supported_clients` is a PENDING placeholder until CC-017 publishes the qualified client matrix.
- `config_digest` covers which variables exist, not their per-environment values; values live in
  the GitHub Environment or host secret store. The inventory lists names found in source but
  missing from `docs/CONFIGURATION.md`; treat a non-empty list as a documentation defect.
- `--image` records a local image ID, not a registry digest. No registry exists yet.

Manifests describe a commit, so they are never committed into it. Attach both files to the
promotion pull request and archive them with the private release records.

## 1. Candidate on `uat`

- [ ] Every PR for the release is merged into `uat` by review, each containing `uat` and green. The merge itself is not tested; CI on the `uat` → `staging` pull request covers the tip.
- [ ] Note the candidate SHA. From a **fresh clone** at that SHA:
      `corepack pnpm install --frozen-lockfile && corepack pnpm build && corepack pnpm typecheck && corepack pnpm lint && corepack pnpm test`.
- [ ] `git diff a31d8bb <sha> -- apps/server/migrations` (or the previous production tag) lists
      only added files. The ledger test fails if any recorded migration changed; the fix is a new
      migration, never an edited one or an edited ledger line.
- [ ] Build the image from the committed tree, never from a working directory:
      `mkdir <ctx> && git archive <sha> | tar -x -C <ctx> && docker build -f <ctx>/infra/Dockerfile -t <tag> <ctx>`.
- [ ] `node scripts/release-manifest.mjs --environment uat --version v0.3.0 --image $(docker image inspect <tag> --format '{{.Id}}') --out <dir>`
      succeeds (it refuses a dirty tree). The manifest file's own sha256 names the release.
- [ ] Rehearsals on disposable data pass: `corepack pnpm test:integration` against a throwaway
      database, and `infra/release-rehearsal.sh`. Set `PREVIOUS_RELEASE=<commit>` to what
      production runs; the default is the commit before the newest migration.
- [ ] Release notes: new behavior, fixes, breaking changes, new migrations, new or renamed
      configuration names, client compatibility, known limitations.

## 2. Promote `uat` → `staging`

- [ ] Open a PR from `uat` into `staging`. Body: candidate SHA, both manifest sha256 values,
      release notes; attach the two files.
- [ ] After review and merge, regenerate the manifest on the `staging` tip with
      `--environment staging`. The merge commit has a new SHA, so also check
      `git rev-parse <staging-tip>^{tree}` equals `git rev-parse <uat-candidate>^{tree}`, and that
      `artifact_digest`, `config_digest` and `schema_versions` equal the `uat` manifest's. Any
      difference means a different thing is being promoted: stop.
- [ ] Back up database and blobs before migrating staging: `infra/backup.sh backup <dir>`
      ([BACKUP.md](BACKUP.md)).
- [ ] Deploy the same artifact. Migrate (`pnpm migrate`, or pilot-serve's startup migration);
      expect `schema version` equal to the last line of `docs/release/MIGRATIONS.sha256`.
- [ ] Smoke: `GET /healthz` 200; the operator listener's `GET /readyz` (CC-016,
      `COCURRENT_OPERATOR_PORT`, never the public port) 200 with `migrations` "schema at <version>"; sign
      in; open an existing project; publish and read a note; run one verification if the runner is
      deployed.
- [ ] Decide and record the rollback route for this release (below) before production.

## 3. Promote `staging` → `production`

- [ ] PR from `staging` into `production` with the staging manifest attached. Same tree/digest
      comparison as above after merge; regenerate with `--environment production`.
- [ ] Fresh backup immediately before the production migration; record its identity in the release
      record.
- [ ] Deploy the artifact staging ran, migrate, smoke as above, then watch failure and freshness
      signals for the agreed interval.
- [ ] Tag the production merge commit (owner pushes tags):
      `git tag -a v0.3.0 <production-sha> -m "Cocurrent v0.3.0"`.
- [ ] Back-merge `production` → `staging` → `uat` if the merge produced commits `uat` lacks.
- [ ] In a follow-up PR to `uat`, set `PREVIOUS_RELEASE` in
      `apps/server/test/release-upgrade.integration.ts` to the new tag, so the next release
      rehearses its upgrade from what production actually runs.

## Rollback is forward repair

An upgraded database cannot be served by the previous release. Its migration code requires the
applied ledger to be an exact prefix of its own migration files; after an upgrade the ledger holds
versions the old binary has never seen, so:

- the previous `pilot-serve-cli.js` exits 1 at startup ("migration history is not append-only: …
  is applied but absent from the source migrations"), because it migrates before it listens;
- the previous `index.js` API stays up but `/readyz` returns 503 with
  `APPLIED_MISSING_FROM_SOURCE`;
- the refusal is atomic: the ledger and every row are unchanged afterwards.

There are no down-migrations and none will be invented. When a release that **added migrations**
misbehaves, choose, in this order:

1. **Forward repair.** Branch `hotfix/<name>` from `production`, fix in code or with a new
   migration, PR into `production`, rehearse it like any release, then back-merge.
2. **Restore the pre-upgrade backup and redeploy the previous artifact.** Every write since the
   backup is lost, so this needs the owner's explicit decision. The procedure is
   [BACKUP.md](BACKUP.md), rehearsed locally but not yet at production size.

The compose healthchecks run `pg_isready` over TCP (`-h 127.0.0.1`). During first initialisation
the PostgreSQL image runs a temporary server on the Unix socket only; a socket check reports healthy
against it, and `backup.sh restore` then failed with "the database system is shutting down".

Never delete or edit `cocurrent_migrations` rows to make an old binary start, and never redeploy a
previous image against an upgraded database. A release that **added no migrations** (identical
`schema_versions` in both manifests) can redeploy the previous artifact: the ledger is unchanged,
so the old binary's check passes. `infra/release-rehearsal.sh` does not exercise that case.

## Proven on a laptop, and not proven

The rehearsals run on Docker Desktop (macOS, linux/arm64) with a few rows of seeded data. They do
show the refusal, the restore order and the manifest's determinism. They do not show:

- anything on a real Linux host: bind-mount ownership of the secret file is only emulated, and
  IPv6 behind Caddy is untested ([STAGING.md](STAGING.md) open items);
- linux/amd64 images;
- upgrade, backup or restore time at production size, or the downtime they cost;
- TLS, Caddy or a public hostname during a rollback (the fallback rehearsal leaves Caddy out);
- moving an image between hosts, or any registry.

## Rehearsal record

2026-10-06, base `94ae486`, PostgreSQL 17.6 (disposable container), Node 24.20.0:

- `release-upgrade.integration.ts`: migrations 0001–0006 from `a31d8bb` applied, every one of the
  23 tables seeded, upgraded with 0007–0017; all previous rows and columns identical afterwards,
  0007/0015 backfills present, current readiness ready; `a31d8bb`'s own `migrate.ts` and
  `readiness.ts` refuse the upgraded schema without changing it. A probe migration that rewrote
  existing rows and an edit to an applied migration were each caught (then removed).
- The real previous binaries, built from a `a31d8bb` worktree, against that upgraded database:
  `pilot-serve-cli.js` exit 1 with the message above; `index.js` `/readyz` HTTP 503
  `APPLIED_MISSING_FROM_SOURCE`; ledger still 17 rows at 0017.
- `infra/Dockerfile` built locally (linux/arm64); all 414 `dist/` files in the image are
  byte-identical to the host build that `artifact_digest` hashes.
- The manifest validated with the library's pinned `jsonschema` as well as the built-in validator.

2026-12-23, previous `f9a8530` (schema 0018) to this change (schema 0019), Docker Desktop,
linux/arm64, `infra/release-rehearsal.sh`, 38 PASS lines, 0 FAIL, four of them deliberate breaks:

| against the database upgraded to 0019 | result |
|---|---|
| previous image `migrate-cli.js` | refused: `0019_note_retirement.sql (version 0019) is applied but absent from the source migrations` |
| previous image pilot server | does not start; ledger and all rows unchanged |
| previous image on the pre-upgrade set plus current revocation records | restores and serves; the note written on the new release is gone, later revocations still hold |
| new image on the pre-upgrade set | restore refused: its migrations are not the backup's ledger |

`pilot-bootstrap-cli.js` of the previous image calls the same migrate and was not run against the
upgraded database. The runtime image went from 668 MB to 372 MB on disk (117 MB to 83 MB of
content) by shipping only what the server loads.
