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

## Tools

| what | command | needs |
|---|---|---|
| Release manifest | `node scripts/release-manifest.mjs --environment <uat\|staging\|production> --out <dir> [--version v0.3.0] [--image sha256:…]` | clean tree at the candidate SHA, `corepack pnpm build` done |
| Manifest tests | `node --test scripts/release-manifest.test.mjs` | built workspace |
| Migration checksum ledger | `corepack pnpm --filter @cocurrent/server test` (`test/migration-ledger.test.ts`), or `cd apps/server/migrations && shasum -a 256 -c ../../../docs/release/MIGRATIONS.sha256` | nothing |
| Upgrade + fallback rehearsal | `COCURRENT_TEST_DATABASE_URL=… corepack pnpm test:integration` (`test/release-upgrade.integration.ts`) | disposable PostgreSQL, full Git history |

The manifest tool writes `release-inventory.json` (source SHA, lockfile sha256, pinned and actual
Node, pinned pnpm, every migration with its sha256, every built `dist/` file with its sha256, the
local image ID when given, and configuration variable **names** — never values) and
`release-manifest.json`, the engineering-library `release-manifest` 1.0 record validated against
`docs/release/release-manifest.schema.json` (a byte copy of the library schema). The manifest's
`identities` carry the source SHA, `artifact_digest` (sha256 of the sorted `dist/` file list) and
`config_digest` (sha256 of the variable names); its `evidence[0]` carries the inventory's sha256.
Hashing the manifest therefore pins source, dependencies, build and configuration surface at once.
Output is byte-identical for the same commit, build and toolchain.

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

- [ ] Every PR for the release is merged into `uat` by review; CI is green on the `uat` tip.
- [ ] Note the candidate SHA. From a **fresh clone** at that SHA:
      `corepack pnpm install --frozen-lockfile && corepack pnpm build && corepack pnpm typecheck && corepack pnpm lint && corepack pnpm test`.
- [ ] `git diff a31d8bb <sha> -- apps/server/migrations` (or the previous production tag) lists
      only added files. The ledger test fails if any recorded migration changed; the fix is a new
      migration, never an edited one or an edited ledger line.
- [ ] Upgrade rehearsal on disposable data passes: `corepack pnpm test:integration` against a
      throwaway database (see "Rehearsal record" below for what it proves).
- [ ] `node scripts/release-manifest.mjs --environment uat --version v0.3.0 --out <dir>` succeeds
      (it refuses a dirty tree). If an image is built, pass `--image $(docker image inspect <tag> --format '{{.Id}}')`.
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

Never delete or edit `cocurrent_migrations` rows to make an old binary start, and never redeploy a
previous image against an upgraded database. A release that **added no migrations** (identical
`schema_versions` in both manifests) can redeploy the previous artifact: the ledger is unchanged,
so the old binary's check passes.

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
