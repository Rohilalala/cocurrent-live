# scripts/dashboard

## Purpose
Labelled fixtures for checking the company dashboard (docs/company-dashboard/) by hand or in a browser. Nothing here is production data or production policy.

## Run / test
```sh
corepack pnpm build
COCURRENT_DATABASE_URL=postgresql://.../<disposable-db> node scripts/dashboard/seed-demo.mjs
```
The script prints one generated password for every demo account. Then serve:
`COCURRENT_PILOT_ENABLED=1 COCURRENT_COLLAB_VERIFICATION=off COCURRENT_PILOT_DATA_DIR=<abs tmp> COCURRENT_PILOT_WEB_DIR=$PWD/apps/dashboard/dist node apps/server/dist/pilot-serve-cli.js`

## Debug
- "refusing: this database already has accounts": point it at an empty, disposable database. It never deletes anything.

## Landmines
- The designated approver rows are inserted directly as a LABELLED FIXTURE, as the server tests do; production appointment arrives in slice 4.
- Approvals run through the real approved-spec transaction, so the revisions are genuine.

## Last updated
2026-09-24
