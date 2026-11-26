# Purpose
Release records that tooling and tests read: `release-manifest.schema.json` (byte copy of the engineering-library release-manifest 1.0 schema) and `MIGRATIONS.sha256` (checksum ledger of every shipped migration). The procedure is `docs/RELEASE.md`.

# Run / test
`node --test scripts/release-manifest.test.mjs` (after `corepack pnpm build`) and `corepack pnpm --filter @cocurrent/server test`.
`cd apps/server/migrations && shasum -a 256 -c ../../../docs/release/MIGRATIONS.sha256`.

# Debug
A ledger failure names the migration. A changed recorded file means an applied migration was edited: restore it and add a new migration instead.

# Landmines
- Never edit or delete a line of `MIGRATIONS.sha256`; only append the line for a new migration, in the same change that adds it.
- Replace the schema only with a byte copy of a new library version; `scripts/release-manifest.mjs` throws on schema keywords it does not implement.
- Generated manifests describe a commit and are never committed here.

# Last updated
2026-10-06
