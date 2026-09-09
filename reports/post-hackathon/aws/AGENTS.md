# Purpose

Evidence for the AWS pilot deployment workstream: the one-host EC2 packaging under `infra/aws/`
and the transport changes that let the connector reach it. This directory is evidence only; it
owns no runtime code.

# Ownership

The AWS implementation session. Owned changes live in `infra/aws/**`, the origin-validation
section of `packages/adapters/src/pilot-client.ts`, the URL/transport portions of
`pilot-api.ts` and `pilot-commands.ts`, and minimal transport wiring in
`apps/server/src/pilot/{config,auth}.ts` and `apps/server/src/pilot-serve-cli.ts`.

Session-state and checkpoint logic, context-query routes, bundle selection, role semantics,
shared schemas, migrations and root dependencies are NOT editable here.

# Run / test

From the worktree root, with Node 24.20.0, pnpm 10.11.0 and Docker on PATH:

```sh
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
corepack pnpm build && corepack pnpm typecheck && corepack pnpm lint
corepack pnpm test && corepack pnpm test:contracts
python3 scripts/validate_pack.py && git diff --check

# infrastructure
bash -n infra/aws/*.sh infra/aws/host/*.sh
docker run --rm -v "$PWD/infra/aws:/mnt:ro" koalaman/shellcheck:stable \
  /mnt/deploy.sh /mnt/local-https-check.sh /mnt/host/bootstrap.sh /mnt/host/backup.sh
aws cloudformation validate-template --profile cocurrent --region ap-south-1 \
  --template-body file://infra/aws/pilot-stack.yaml

# the end-to-end HTTPS gate (real stack, real Caddyfile, real TLS)
./infra/aws/local-https-check.sh            # add --keep to leave it up, --down to stop it
```

# Debug

`REPORT.md` carries per-gate command, exit and observed result, with implemented / locally
tested / cloud tested / not-run kept separate. `STATUS.json` is the machine-readable version.
`JOURNAL.md` is chronological.

The HTTPS gate prints one `PASS`/`FAIL` line per check and a final `RESULT:` line; its exit
code is the number of failures, so a non-zero exit is always accompanied by named checks.

# Landmines

- A local container run is NOT an AWS test, and one Mac with two clients is NOT a second
  laptop. Everything under "locally tested" stops at the laptop boundary.
- `local-https-check.sh` uses Caddy's own local CA, trusted for that one process through
  `NODE_EXTRA_CA_CERTS`. That is not Let's Encrypt and not a real browser; certificate
  validation is never disabled, but the trust anchor is a laptop-only one.
- `pilot.localtest.me` resolves to 127.0.0.1 publicly. It is what lets the certificate
  subject, the SNI and the URL agree without `/etc/hosts` and without root.
- `docker compose exec` BYPASSES the image entrypoint, and the entrypoint is what turns the
  mounted secret into `COCURRENT_DATABASE_URL`. Every one-off command must name it:
  `exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/<cli>.js`.
- The bootstrap CLI is TTY-only and reads the password without echo. It is driven with
  `expect` + `log_user 0`; never `script`, which echoes the secret it forwards.
- `pnpm format:check` fails on 108 pre-existing files. Not this branch's doing; do not
  reformat as a side effect.
- `scripts/validate_pack.py` reports `Missing top-level guide website`. Pre-existing:
  `website/AGENTS.md` is absent at the base commit `a31d8bb` and this branch does not touch
  `website/`. It has also been seen reporting `node_modules` after a `pnpm install`.

# Last updated

2026-09-09
